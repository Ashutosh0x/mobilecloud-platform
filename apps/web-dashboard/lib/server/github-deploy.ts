/**
 * Read-only GitHub Actions deployment feed.
 *
 * Uses the public GitHub REST API (optionally with a server-side token) and
 * caches for 20 seconds. The token is never returned to a client.
 */
type GithubRun = {
  id: number;
  name: string;
  workflow: string;
  branch: string;
  sha: string;
  commit: string;
  actor: string;
  event: string;
  status: string;
  conclusion: string | null;
  runNumber: number;
  createdAt: string;
  updatedAt: string;
  url: string;
  jobs: GithubJob[];
};

type GithubJob = { name: string; status: string; conclusion: string | null; startedAt: string | null; completedAt: string | null; steps: { name: string; status: string; conclusion: string | null }[] };

const CACHE_MS = 20_000;
let cache: { at: number; value: unknown } | null = null;

function repo(): string | null {
  const value = (process.env.GITHUB_REPOSITORY ?? "Ashutosh0x/mobilecloud-platform").trim();
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value) ? value : null;
}

async function github(path: string): Promise<Record<string, unknown>> {
  const token = process.env.GITHUB_TOKEN?.trim();
  const response = await fetch(`https://api.github.com${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "MobileCloud-deployment-dashboard",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(`GitHub API returned ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

export async function readGithubDeployments() {
  const repository = repo();
  if (!repository) return { configured: false, reason: "GITHUB_REPOSITORY is invalid.", runs: [], repository: null };
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  try {
    const runsResponse = await github(`/repos/${repository}/actions/runs?per_page=8`);
    const runs = Array.isArray(runsResponse.workflow_runs) ? runsResponse.workflow_runs : [];
    const latest = runs[0];
    let jobs: GithubJob[] = [];
    if (latest && typeof latest.id === "number") {
      try {
        const jobResponse = await github(`/repos/${repository}/actions/runs/${latest.id}/jobs?per_page=30`);
        const rows = Array.isArray(jobResponse.jobs) ? jobResponse.jobs : [];
        jobs = rows.map((job) => {
          const row = job as Record<string, unknown>;
          const steps = Array.isArray(row.steps) ? row.steps : [];
          return {
            name: typeof row.name === "string" ? row.name : "job",
            status: typeof row.status === "string" ? row.status : "unknown",
            conclusion: typeof row.conclusion === "string" ? row.conclusion : null,
            startedAt: typeof row.started_at === "string" ? row.started_at : null,
            completedAt: typeof row.completed_at === "string" ? row.completed_at : null,
            steps: steps.map((step) => {
              const item = step as Record<string, unknown>;
              return {
                name: typeof item.name === "string" ? item.name : "step",
                status: typeof item.status === "string" ? item.status : "unknown",
                conclusion: typeof item.conclusion === "string" ? item.conclusion : null,
              };
            }),
          };
        });
      } catch {
        // Jobs are optional; the run list is still useful.
      }
    }
    const value = {
      configured: true,
      repository,
      tokenConfigured: Boolean(process.env.GITHUB_TOKEN?.trim()),
      checkedAt: new Date().toISOString(),
      runs: runs.map((run) => {
        const row = run as Record<string, unknown>;
        return {
          id: Number(row.id),
          name: typeof row.name === "string" ? row.name : "workflow",
          workflow: typeof row.workflow_id === "number" ? String(row.workflow_id) : "",
          branch: typeof row.head_branch === "string" ? row.head_branch : "",
          sha: typeof row.head_sha === "string" ? row.head_sha : "",
          commit: typeof row.display_title === "string" ? row.display_title : "",
          actor: typeof row.actor === "object" && row.actor && "login" in row.actor ? String((row.actor as { login: unknown }).login) : "",
          event: typeof row.event === "string" ? row.event : "",
          status: typeof row.status === "string" ? row.status : "unknown",
          conclusion: typeof row.conclusion === "string" ? row.conclusion : null,
          runNumber: Number(row.run_number ?? 0),
          createdAt: typeof row.created_at === "string" ? row.created_at : "",
          updatedAt: typeof row.updated_at === "string" ? row.updated_at : "",
          url: typeof row.html_url === "string" ? row.html_url : "",
          jobs: Number(row.id) === Number(latest?.id) ? jobs : [],
        } satisfies GithubRun;
      }),
    };
    cache = { at: Date.now(), value };
    return value;
  } catch (error) {
    return {
      configured: false,
      repository,
      reason: error instanceof Error ? error.message : "GitHub Actions is unreachable.",
      runs: [],
    };
  }
}
