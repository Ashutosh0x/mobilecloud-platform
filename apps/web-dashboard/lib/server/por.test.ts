import assert from "node:assert/strict";
import { generateKeyPairSync, sign as edSign } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openDb } from "./db.ts";
import {
  POR_STATUSES,
  UNVERIFIED_QUORUM_PREFIX,
  VERIFIED_QUORUM_PREFIX,
  attestationMessage,
  insertAttestation,
  isVerifiedQuorum,
  parseSignerRegistry,
  porState,
  readAttestationSignatures,
  validateAttestation,
  verifyQuorum,
} from "./por.ts";

const db = openDb(join(mkdtempSync(join(tmpdir(), "mc-por-")), "t.db"));
const owner = "owner-1";

const valid = {
  status: "healthy",
  reserveRatioBps: 10050,
  totalBackingBase: "1000000000000000000000",
  totalLiabilitiesBase: "995000000000000000000",
  netDifferenceBase: "5000000000000000000",
  evidenceAgeSec: 120,
  ledgerSequence: 42,
  digest: "abcdef0123456789",
  quorum: "3-of-5",
  observedAt: 1_700_000_000_000,
} as const;

/** A signer key pair, and the public key in the hex form the registry uses. */
function signer() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { hex: raw.toString("hex"), privateKey };
}

/** Signs the canonical message for an attestation. */
function signAttestation(value: typeof valid, privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"]) {
  const message = attestationMessage(value);
  return edSign(null, message, privateKey).toString("hex");
}

test("attestation validation rejects anything the kernel did not produce", () => {
  assert.equal(validateAttestation(valid).ok, true);
  assert.deepEqual(POR_STATUSES.length, 6);

  const bad = (input: Record<string, unknown>) => {
    const result = validateAttestation(input);
    assert.equal(result.ok, false, `expected rejection for ${JSON.stringify(input)}`);
  };
  bad({ ...valid, status: "trust-me" });
  bad({ ...valid, reserveRatioBps: 1.5 });
  bad({ ...valid, reserveRatioBps: -1 });
  bad({ ...valid, reserveRatioBps: 2_000_000 });
  bad({ ...valid, totalBackingBase: "-5" });
  bad({ ...valid, totalBackingBase: "1e18" });
  bad({ ...valid, totalLiabilitiesBase: 995_000 });
  bad({ ...valid, evidenceAgeSec: -1 });
  bad({ ...valid, ledgerSequence: 1.2 });
  bad({ ...valid, digest: "not-hex" });
  bad({ ...valid, quorum: "x".repeat(200) });
});

test("an account with no published attestation is explicitly unverified", () => {
  const state = porState(db, "nobody");
  assert.equal(state.verified, false);
  assert.equal(state.status, "unverified");
  assert.equal(state.attestation, null);
  assert.match(state.reason, /unverified/i);
});

test("a stored attestation is served back verbatim, with base units unrounded", () => {
  const input = validateAttestation(valid);
  assert.equal(input.ok, true);
  if (!input.ok) return;
  const recorded = insertAttestation(db, owner, input.value);
  assert.equal(recorded.totalBackingBase, valid.totalBackingBase);

  const state = porState(db, owner);
  // No signer registry is configured in this process, so the console did not
  // check anything: the figures are an attestation, never a proof.
  assert.equal(state.verified, false);
  assert.equal(state.status, "unverified");
  assert.match(state.reason, /not verified by this console/i);
  assert.equal(state.attestation?.reserveRatioBps, 10050);
  assert.equal(state.attestation?.totalBackingBase, valid.totalBackingBase);
  assert.equal(state.attestation?.netDifferenceBase, valid.netDifferenceBase);
  assert.equal(state.attestation?.digest, valid.digest);
});

test("a newer attestation supersedes the previous one", () => {
  const next = validateAttestation({ ...valid, status: "critical", reserveRatioBps: 9000, digest: "ffeeddccbbaa9988" });
  assert.equal(next.ok, true);
  if (!next.ok) return;
  insertAttestation(db, owner, next.value);
  const state = porState(db, owner);
  assert.equal(state.status, "unverified");
  assert.equal(state.attestation?.digest, "ffeeddccbbaa9988");
});

test("attestations never leak between accounts", () => {
  const state = porState(db, "someone-else");
  assert.equal(state.verified, false);
});

test("the signer registry is read from the environment and defaults to every signer", () => {
  const one = signer();
  const two = signer();
  const registry = parseSignerRegistry({
    MOBILECLOUD_POR_SIGNERS: `${one.hex}, ${two.hex}, ${one.hex}`,
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(registry.signers.length, 2);
  assert.equal(registry.threshold, 2);

  const strict = parseSignerRegistry({
    MOBILECLOUD_POR_SIGNERS: `${one.hex},${two.hex}`,
    MOBILECLOUD_POR_QUORUM: "1",
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(strict.threshold, 1);
  assert.equal(parseSignerRegistry({} as unknown as NodeJS.ProcessEnv).signers.length, 0);
});

test("a quorum of registered signers is verified against the canonical message", () => {
  const one = signer();
  const two = signer();
  const registry = { signers: [one.hex, two.hex], threshold: 2 };
  const signatures = [
    { signer: one.hex, signature: signAttestation(valid, one.privateKey) },
    { signer: two.hex, signature: signAttestation(valid, two.privateKey) },
  ];
  const result = verifyQuorum(valid, signatures, registry);
  assert.equal(result.verified, true);
  assert.match(result.marker, new RegExp(`^${VERIFIED_QUORUM_PREFIX}`));
  assert.equal(isVerifiedQuorum(result.marker), true);
});

test("a signature over different figures does not verify", () => {
  const one = signer();
  const two = signer();
  const registry = { signers: [one.hex, two.hex], threshold: 2 };
  // The signers signed the honest attestation; the submitted one claims a
  // different ratio.
  const signatures = [
    { signer: one.hex, signature: signAttestation(valid, one.privateKey) },
    { signer: two.hex, signature: signAttestation(valid, two.privateKey) },
  ];
  const tampered = { ...valid, reserveRatioBps: 99_999 };
  const result = verifyQuorum(tampered, signatures, registry);
  assert.equal(result.verified, false);
  assert.match(result.marker, new RegExp(`^${UNVERIFIED_QUORUM_PREFIX}`));
  assert.equal(isVerifiedQuorum(result.marker), false);
});

test("a signature from an unregistered signer does not count", () => {
  const registered = signer();
  const stranger = signer();
  const registry = { signers: [registered.hex], threshold: 1 };
  const result = verifyQuorum(valid, [{ signer: stranger.hex, signature: signAttestation(valid, stranger.privateKey) }], registry);
  assert.equal(result.verified, false);
});

test("without a registry the result is unverified, never a proof", () => {
  const result = verifyQuorum(valid, [], { signers: [], threshold: 0 });
  assert.equal(result.verified, false);
  assert.match(result.marker, new RegExp(`^${UNVERIFIED_QUORUM_PREFIX}`));
});

test("the signature list is checked before it is used", () => {
  assert.equal(readAttestationSignatures(undefined).ok, true);
  assert.equal(readAttestationSignatures(null).ok, true);
  assert.equal(readAttestationSignatures("nope").ok, false);
  assert.equal(readAttestationSignatures([{ signer: "short", signature: "aa" }]).ok, false);
  assert.equal(readAttestationSignatures([{ signer: "a".repeat(64), signature: "aa" }]).ok, false);
  const good = readAttestationSignatures([{ signer: "b".repeat(64), signature: "c".repeat(128) }]);
  assert.equal(good.ok, true);
  assert.equal(good.ok && good.value[0].signer, "b".repeat(64));
});
