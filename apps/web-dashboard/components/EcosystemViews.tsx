"use client";

import { FormEvent, useEffect, useState } from "react";
import { request, useCloud } from "@/lib/store";
import { Select } from "@/components/Select";

type Snapshot = {
  authority: string;
  zones: { id: string; name: string; ttl: number; policy: string }[];
  records: { id: string; zoneId: string; type: string; name: string; value: string; ttl: number; country: string | null; weight: number; priority: number }[];
  checks: { id: string; name: string; url: string; lastStatus: number | null; lastLatencyMs: number | null; lastError: string | null }[];
  pops: { id: string; regionId: string; name: string; country: string; continent: string; address: string; healthUrl: string | null; sovereignty: string | null; costNote: string | null; healthy: boolean | null; latencyMs: number | null }[];
  cache: { id: string; path: string; ttlSeconds: number }[];
  fleet: { optedIn: boolean; cpuLimit: number | null; bandwidthMb: number | null; devices: { id: string; name: string; platform: string; lastActive: number | null }[]; earnings: null; earningsDetail: string };
  ledger: { entries: { id: string; direction: string; amount: string; currency: string; memo: string }[]; totals: { currency: string; amount: string }[]; settled: boolean; detail: string };
  compliance: { id: string; region: string; regulation: string; note: string }[];
  unavailable: { name: string; detail: string }[];
};

function useEcosystem() {
  const { setToast } = useCloud();
  const [data, setData] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<null | { path: string; title: string }>(null);
  async function reload() {
    const next = await request("ecosystem") as Snapshot;
    setData(next);
    setError(null);
  }
  useEffect(() => {
    reload().catch((reason) => setError(reason instanceof Error ? reason.message : "The control plane is unreachable."));
  }, []);
  async function submit(path: string, body: unknown, ok: string) {
    try {
      await request(path, { method: "POST", body: JSON.stringify(body) });
      await reload();
      setToast(ok);
    } catch (reason) {
      setToast(reason instanceof Error ? reason.message : "Request failed");
    }
  }
  async function remove(path: string) {
    try {
      await request(path, { method: "DELETE" });
      await reload();
      setToast("Removed");
    } catch (reason) {
      setToast(reason instanceof Error ? reason.message : "Request failed");
    }
  }
  function askRemove(path: string, title: string) {
    setPendingDelete({ path, title });
  }
  const confirm = pendingDelete ? (
    <div className="modal-back" onClick={() => setPendingDelete(null)}>
      <div className="modal" role="dialog" aria-label={pendingDelete.title} onClick={(event) => event.stopPropagation()}>
        <h3>{pendingDelete.title}</h3>
        <p className="sub">This removes the stored row on this server.</p>
        <button className="danger" type="button" onClick={() => { const path = pendingDelete.path; setPendingDelete(null); void remove(path); }}>Delete</button>
        <button className="ghost" type="button" onClick={() => setPendingDelete(null)}>Cancel</button>
      </div>
    </div>
  ) : null;
  return { data, error, submit, askRemove, confirm };
}

function Unavailable({ rows }: { rows: { name: string; detail: string }[] | undefined }) {
  if (!rows) return null;
  return (
    <article className="panel">
      <h3>Not running on this server</h3>
      {rows.map((row) => <div key={row.name} className="list-row"><div><div className="name">{row.name}</div><div className="sub">{row.detail}</div></div><span className="badge warn">unavailable</span></div>)}
    </article>
  );
}

export function DnsView() {
  const { data, error, submit, askRemove, confirm } = useEcosystem();
  const [name, setName] = useState("");
  const [policy, setPolicy] = useState("geolocation");
  const [zoneId, setZoneId] = useState("");
  const [type, setType] = useState("A");
  const [recordName, setRecordName] = useState("@");
  const [value, setValue] = useState("");
  const [country, setCountry] = useState("");
  const [previewZone, setPreviewZone] = useState("");
  const [previewCountry, setPreviewCountry] = useState("");
  const [decision, setDecision] = useState<string | null>(null);
  const [checkName, setCheckName] = useState("");
  const [checkUrl, setCheckUrl] = useState("");
  if (error) return <p className="banner bad">{error}</p>;
  if (!data) return <p className="skeleton" aria-busy="true" />;
  return (
    <>
      <header className="page-head"><div><h2>DNS</h2><p>{data.authority}</p></div></header>
      <form className="form-row" onSubmit={(e) => { e.preventDefault(); void submit("dns/zones", { name, policy, ttl: 300 }, "Zone stored. It was not published."); setName(""); }}>
        <input aria-label="Zone name" placeholder="example.com" value={name} onChange={(e) => setName(e.target.value)} required />
        <Select
          ariaLabel="Routing policy"
          value={policy}
          options={[
            { value: "geolocation", label: "Geolocation" },
            { value: "latency", label: "Latency, after a probe", hint: "Needs a completed health probe" },
            { value: "weighted", label: "Highest weight" },
            { value: "failover", label: "Failover priority" },
          ]}
          onValueChange={setPolicy}
        />
        <button className="primary" type="submit">Save zone</button>
      </form>
      <article className="panel">
        {data.zones.map((zone) => (
          <div key={zone.id} className="list-row">
            <div><div className="name">{zone.name}</div><div className="sub">{zone.policy} · TTL {zone.ttl}s · stored locally</div></div>
            <button className="ghost" type="button" onClick={() => askRemove(`dns/zones/${zone.id}`, `Delete ${zone.name}?`)}>Delete</button>
          </div>
        ))}
        {data.zones.length === 0 && <p className="empty">No zones yet.</p>}
      </article>
      <form className="panel" onSubmit={(e) => { e.preventDefault(); if (!zoneId) return; void submit("dns/records", { zoneId, type, name: recordName, value, country }, "Record stored. It was not published."); setValue(""); }}>
        <h3>Record</h3>
        <div className="form-row">
          <Select
            ariaLabel="Zone"
            value={zoneId}
            placeholder="Zone"
            required
            options={data.zones.map((zone) => ({ value: zone.id, label: zone.name }))}
            onValueChange={setZoneId}
          />
          <Select
            ariaLabel="Type"
            value={type}
            options={["A", "AAAA", "CNAME", "TXT", "MX", "NS"].map((item) => ({ value: item, label: item }))}
            onValueChange={setType}
          />
          <input aria-label="Record name" value={recordName} onChange={(e) => setRecordName(e.target.value)} required />
          <input aria-label="Record value" placeholder="Value" value={value} onChange={(e) => setValue(e.target.value)} required />
          <input aria-label="Country" placeholder="IN" value={country} onChange={(e) => setCountry(e.target.value)} maxLength={2} />
          <button className="primary" type="submit">Save record</button>
        </div>
        {data.records.map((record) => (
          <div key={record.id} className="list-row">
            <div><div className="name">{record.type} {record.name}</div><div className="sub">{record.value} · {record.country || "default"} · weight {record.weight}</div></div>
            <button className="ghost" type="button" onClick={() => askRemove(`dns/records/${record.id}`, "Delete this record?")}>Delete</button>
          </div>
        ))}
      </form>
      <form className="panel" onSubmit={async (e) => {
        e.preventDefault();
        try {
          const result = await request(`dns/resolve?zone=${encodeURIComponent(previewZone)}&country=${encodeURIComponent(previewCountry)}`) as { value: string | null; reason: string };
          setDecision(result.value ? `${result.value} — ${result.reason}` : result.reason);
        } catch (reason) {
          setDecision(reason instanceof Error ? reason.message : "Resolve failed");
        }
      }}>
        <h3>Routing preview</h3>
        <p className="sub">This reads the stored A records. It does not query the public DNS.</p>
        <div className="form-row">
          <input aria-label="Preview zone" placeholder="example.com" value={previewZone} onChange={(e) => setPreviewZone(e.target.value)} required />
          <input aria-label="Preview country" placeholder="IN" value={previewCountry} onChange={(e) => setPreviewCountry(e.target.value)} maxLength={2} />
          <button className="primary" type="submit">Resolve</button>
        </div>
        {decision && <p className="banner">{decision}</p>}
      </form>
      {confirm}
      <form className="panel" onSubmit={(e: FormEvent) => { e.preventDefault(); void submit("health", { name: checkName, url: checkUrl }, "Health check saved. It has not been probed."); setCheckName(""); setCheckUrl(""); }}>
        <h3>Health checks</h3>
        <div className="form-row">
          <input aria-label="Check name" placeholder="Name" value={checkName} onChange={(e) => setCheckName(e.target.value)} required />
          <input aria-label="Check URL" placeholder="https://example.com/health" value={checkUrl} onChange={(e) => setCheckUrl(e.target.value)} required />
          <button className="primary" type="submit">Save</button>
        </div>
        {data.checks.map((check) => (
          <div key={check.id} className="list-row">
            <div>
              <div className="name">{check.name}</div>
              <div className="sub">{check.url} · {check.lastStatus == null ? "not probed" : `HTTP ${check.lastStatus}${check.lastLatencyMs != null ? `, ${check.lastLatencyMs} ms` : ""}`}{check.lastError ? ` · ${check.lastError}` : ""}</div>
            </div>
            <button className="ghost" type="button" onClick={() => void submit(`health/${check.id}/probe`, {}, "Probe finished")}>Probe</button>
          </div>
        ))}
      </form>
    </>
  );
}

export function RegionsView() {
  const { data, error, submit, askRemove, confirm } = useEcosystem();
  const [regionId, setRegionId] = useState("");
  const [name, setName] = useState("");
  const [country, setCountry] = useState("");
  const [continent, setContinent] = useState("AS");
  const [address, setAddress] = useState("");
  const [healthUrl, setHealthUrl] = useState("");
  const [sovereignty, setSovereignty] = useState("");
  if (error) return <p className="banner bad">{error}</p>;
  if (!data) return <p className="skeleton" aria-busy="true" />;
  return (
    <>
      <header className="page-head"><div><h2>Regions</h2><p>A region exists only after you save it. Health stays unknown until a probe completes.</p></div></header>
      <form className="panel" onSubmit={(e) => { e.preventDefault(); void submit("pops", { regionId, name, country, continent, address, healthUrl, sovereignty }, "Region stored. It has not been probed."); }}>
        <div className="form-row">
          <input aria-label="Region id" placeholder="in-mum-1" value={regionId} onChange={(e) => setRegionId(e.target.value)} required />
          <input aria-label="Region name" placeholder="Mumbai" value={name} onChange={(e) => setName(e.target.value)} required />
          <input aria-label="Country" placeholder="IN" value={country} onChange={(e) => setCountry(e.target.value)} maxLength={2} required />
          <Select
            ariaLabel="Continent"
            value={continent}
            options={["AF", "AN", "AS", "EU", "NA", "OC", "SA"].map((item) => ({ value: item, label: item }))}
            onValueChange={setContinent}
          />
          <input aria-label="Address" placeholder="192.0.2.10" value={address} onChange={(e) => setAddress(e.target.value)} required />
          <input aria-label="Health URL" placeholder="https://example.com/health" value={healthUrl} onChange={(e) => setHealthUrl(e.target.value)} />
          <input aria-label="Sovereignty" placeholder="DPDP" value={sovereignty} onChange={(e) => setSovereignty(e.target.value)} />
          <button className="primary" type="submit">Save region</button>
        </div>
      </form>
      <article className="panel">
        {data.pops.map((pop) => (
          <div key={pop.id} className="list-row">
            <div>
              <div className="name">{pop.regionId} · {pop.name}</div>
              <div className="sub">{pop.country}/{pop.continent} · {pop.address} · {pop.healthy === null ? "not probed" : pop.healthy ? `healthy${pop.latencyMs != null ? `, ${pop.latencyMs} ms` : ""}` : "unhealthy"}{pop.sovereignty ? ` · ${pop.sovereignty}` : ""}{pop.costNote ? ` · note: ${pop.costNote}` : ""}</div>
            </div>
            <button className="ghost" type="button" onClick={() => void submit(`pops/${pop.id}/probe`, {}, "Probe finished")}>Probe</button>
            <button className="ghost" type="button" onClick={() => askRemove(`pops/${pop.id}`, `Delete ${pop.regionId}?`)}>Delete</button>
          </div>
        ))}
        {data.pops.length === 0 && <p className="empty">No regions stored.</p>}
      </article>
      {confirm}
      <Unavailable rows={data.unavailable.filter((row) => row.name === "BGP and ASN" || row.name === "Public DNS")} />
    </>
  );
}

export function CdnView() {
  const { data, error, submit, askRemove, confirm } = useEcosystem();
  const [path, setPath] = useState("");
  const [ttl, setTtl] = useState("60");
  if (error) return <p className="banner bad">{error}</p>;
  if (!data) return <p className="skeleton" aria-busy="true" />;
  return (
    <>
      <header className="page-head"><div><h2>CDN</h2><p>Rules are saved on this server. No edge cache will apply them.</p></div></header>
      <form className="form-row" onSubmit={(e) => { e.preventDefault(); void submit("cache", { path, ttlSeconds: Number(ttl) }, "Rule saved. Nothing was cached."); setPath(""); }}>
        <input aria-label="Path" placeholder="/assets" value={path} onChange={(e) => setPath(e.target.value)} required />
        <input aria-label="TTL seconds" value={ttl} onChange={(e) => setTtl(e.target.value)} required />
        <button className="primary" type="submit">Save rule</button>
      </form>
      <article className="panel">
        {data.cache.map((rule) => (
          <div key={rule.id} className="list-row">
            <div><div className="name">{rule.path}</div><div className="sub">{rule.ttlSeconds}s · not applied</div></div>
            <button className="ghost" type="button" onClick={() => askRemove(`cache/${rule.id}`, `Delete ${rule.path}?`)}>Delete</button>
          </div>
        ))}
        {data.cache.length === 0 && <p className="empty">No cache rules.</p>}
      </article>
      {confirm}
    </>
  );
}

export function FleetView() {
  const { data, error, submit } = useEcosystem();
  const [cpu, setCpu] = useState<string | null>(null);
  const [bandwidth, setBandwidth] = useState<string | null>(null);
  const cpuValue = cpu ?? (data?.fleet.cpuLimit == null ? "" : String(data.fleet.cpuLimit));
  const bandwidthValue = bandwidth ?? (data?.fleet.bandwidthMb == null ? "" : String(data.fleet.bandwidthMb));
  if (error) return <p className="banner bad">{error}</p>;
  if (!data) return <p className="skeleton" aria-busy="true" />;
  return (
    <>
      <header className="page-head"><div><h2>Fleet</h2><p>{data.fleet.earningsDetail}</p></div></header>
      <form className="panel" onSubmit={(e) => { e.preventDefault(); void submit("fleet", { optedIn: !data.fleet.optedIn, cpuLimit: cpuValue, bandwidthMb: bandwidthValue }, "Fleet policy saved. No phone was enrolled."); }}>
        <div className="toggle">
          <div><b>{data.fleet.optedIn ? "Opted in" : "Opted out"}</b><div className="sub">Saving this does not put this computer on a mesh.</div></div>
          <button className={data.fleet.optedIn ? "primary" : "ghost"} type="submit">{data.fleet.optedIn ? "Opt out" : "Opt in"}</button>
        </div>
        <div className="form-row">
          <input aria-label="CPU limit" placeholder="CPU limit" value={cpuValue} onChange={(e) => setCpu(e.target.value)} />
          <input aria-label="Bandwidth MB" placeholder="Bandwidth MB" value={bandwidthValue} onChange={(e) => setBandwidth(e.target.value)} />
        </div>
      </form>
      <article className="panel">
        <h3>Linked devices</h3>
        {data.fleet.devices.map((device) => <div key={device.id} className="list-row"><div><div className="name">{device.name}</div><div className="sub">{device.platform} · not serving traffic</div></div></div>)}
        {data.fleet.devices.length === 0 && <p className="empty">No device is linked.</p>}
      </article>
    </>
  );
}

export function FurlPayView() {
  const { data, error, submit, askRemove, confirm } = useEcosystem();
  const [direction, setDirection] = useState("in");
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState("USD");
  const [memo, setMemo] = useState("");
  if (error) return <p className="banner bad">{error}</p>;
  if (!data) return <p className="skeleton" aria-busy="true" />;
  return (
    <>
      <header className="page-head"><div><h2>FurlPay</h2><p>{data.ledger.detail}</p></div></header>
      <article className="panel">
        {data.ledger.totals.length === 0 && <p className="empty">No recorded total.</p>}
        {data.ledger.totals.map((total) => <div key={total.currency} className="list-row"><div><div className="name">{total.amount} {total.currency}</div><div className="sub">Recorded sum · not settled</div></div></div>)}
      </article>
      <form className="form-row" onSubmit={(e) => { e.preventDefault(); void submit("ledger", { direction, amount, currency, memo }, "Entry recorded. Nothing was settled."); setAmount(""); setMemo(""); }}>
        <Select
          ariaLabel="Direction"
          value={direction}
          options={[{ value: "in", label: "In" }, { value: "out", label: "Out" }]}
          onValueChange={setDirection}
        />
        <input aria-label="Amount" placeholder="10.00" value={amount} onChange={(e) => setAmount(e.target.value)} required />
        <input aria-label="Currency" value={currency} onChange={(e) => setCurrency(e.target.value)} required />
        <input aria-label="Memo" placeholder="Memo" value={memo} onChange={(e) => setMemo(e.target.value)} required />
        <button className="primary" type="submit">Record</button>
      </form>
      <article className="panel">
        {data.ledger.entries.map((entry) => (
          <div key={entry.id} className="list-row">
            <div><div className="name">{entry.direction} {entry.amount} {entry.currency}</div><div className="sub">{entry.memo}</div></div>
            <button className="ghost" type="button" onClick={() => askRemove(`ledger/${entry.id}`, "Delete this ledger note?")}>Delete</button>
          </div>
        ))}
      </article>
      {confirm}
    </>
  );
}

export function ComplianceView() {
  const { data, error, submit, askRemove, confirm } = useEcosystem();
  const [region, setRegion] = useState("");
  const [regulation, setRegulation] = useState("");
  const [note, setNote] = useState("");
  if (error) return <p className="banner bad">{error}</p>;
  if (!data) return <p className="skeleton" aria-busy="true" />;
  return (
    <>
      <header className="page-head"><div><h2>Compliance</h2><p>A saved note is a reminder. It is not a certification.</p></div></header>
      <form className="form-row" onSubmit={(e) => { e.preventDefault(); void submit("compliance", { region, regulation, note }, "Note saved. Nothing was certified."); setRegion(""); setRegulation(""); setNote(""); }}>
        <input aria-label="Region" placeholder="India" value={region} onChange={(e) => setRegion(e.target.value)} required />
        <input aria-label="Regulation" placeholder="DPDP" value={regulation} onChange={(e) => setRegulation(e.target.value)} required />
        <input aria-label="Note" placeholder="What this reminder is for" value={note} onChange={(e) => setNote(e.target.value)} required />
        <button className="primary" type="submit">Save note</button>
      </form>
      <article className="panel">
        {data.compliance.map((rule) => (
          <div key={rule.id} className="list-row">
            <div><div className="name">{rule.region} · {rule.regulation}</div><div className="sub">{rule.note}</div></div>
            <button className="ghost" type="button" onClick={() => askRemove(`compliance/${rule.id}`, "Delete this note?")}>Delete</button>
          </div>
        ))}
        {data.compliance.length === 0 && <p className="empty">No compliance notes.</p>}
      </article>
      {confirm}
    </>
  );
}
