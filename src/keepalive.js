#!/usr/bin/env node

/**
 * SUPABASE KEEPALIVE - OpenSourcePatents LLC
 * ============================================
 * Prevents free-tier Supabase projects from pausing due to 7-day inactivity.
 * Runs every 6 days via GitHub Actions cron.
 *
 * Features:
 *   - Triple-source project config: env vars, JSON file, hardcoded fallback
 *   - Exponential backoff retry with jitter (up to 5 attempts)
 *   - Email notification via Supabase Edge Function or GitHub Actions
 *   - Logs results to a dedicated Supabase status table
 *   - Creates GitHub Issues on failure
 *   - Exit code 1 on any project failure (triggers GH Actions failure notification)
 *
 * Author: Charlie Dowd / OpenSourcePatents LLC
 */

const fs = require("fs");
const path = require("path");

// ============================================================================
// CONFIGURATION LAYER - Three sources, merged with priority
// ============================================================================

// Priority 1: Hardcoded fallback
// Add your projects here, or use config/projects.json, or set env vars.
// All three sources get merged automatically.
//
// Example:
//   { name: "MyApp", url: "", anonKey: "", envUrl: "MYAPP_SUPABASE_URL", envKey: "MYAPP_SUPABASE_ANON_KEY" }
//
// Leave url/anonKey empty and set envUrl/envKey to pull from environment variables (recommended).
const HARDCODED_PROJECTS = [];

// Notification config
const NOTIFICATION_CONFIG = {
  email: process.env.NOTIFY_EMAIL || "",
  statusProjectUrl: process.env.STATUS_SUPABASE_URL || "",
  statusProjectKey: process.env.STATUS_SUPABASE_ANON_KEY || "",
  githubToken: process.env.GITHUB_TOKEN || "",
  githubRepo: process.env.GITHUB_REPOSITORY || "OpenSourcePatents/supabase-keepalive",
  pushoverUserKey: process.env.PUSHOVER_USER_KEY || "",
  pushoverAppToken: process.env.PUSHOVER_APP_TOKEN || "",
};

// ============================================================================
// PROJECT RESOLUTION - Merge all three config sources
// ============================================================================

function resolveProjects() {
  let projects = [];

  // Source 1: JSON config file
  const configPath = path.join(__dirname, "..", "config", "projects.json");
  if (fs.existsSync(configPath)) {
    try {
      const fileProjects = JSON.parse(fs.readFileSync(configPath, "utf-8"));
      if (Array.isArray(fileProjects)) {
        projects = fileProjects.map((p) => ({
          name: p.name,
          url: p.url || "",
          anonKey: p.anonKey || "",
          envUrl: p.envUrl || "",
          envKey: p.envKey || "",
        }));
        console.log(`[CONFIG] Loaded ${projects.length} projects from projects.json`);
      }
    } catch (err) {
      console.warn(`[CONFIG] Failed to parse projects.json: ${err.message}`);
    }
  }

  // Source 2: Environment variable (JSON array)
  if (process.env.SUPABASE_PROJECTS) {
    try {
      const envProjects = JSON.parse(process.env.SUPABASE_PROJECTS);
      if (Array.isArray(envProjects)) {
        // Merge: env projects override file projects by name
        for (const ep of envProjects) {
          const existing = projects.findIndex(
            (p) => p.name.toLowerCase() === ep.name.toLowerCase()
          );
          if (existing >= 0) {
            projects[existing] = { ...projects[existing], ...ep };
          } else {
            projects.push(ep);
          }
        }
        console.log(`[CONFIG] Merged ${envProjects.length} projects from SUPABASE_PROJECTS env`);
      }
    } catch (err) {
      console.warn(`[CONFIG] Failed to parse SUPABASE_PROJECTS env: ${err.message}`);
    }
  }

  // Source 3: Hardcoded fallback - fill in any missing
  for (const hp of HARDCODED_PROJECTS) {
    const existing = projects.findIndex(
      (p) => p.name.toLowerCase() === hp.name.toLowerCase()
    );
    if (existing < 0) {
      projects.push(hp);
    }
  }

  // Resolve actual URLs and keys from env vars
  for (const project of projects) {
    if (!project.url && project.envUrl && process.env[project.envUrl]) {
      project.url = process.env[project.envUrl];
    }
    if (!project.anonKey && project.envKey && process.env[project.envKey]) {
      project.anonKey = process.env[project.envKey];
    }
  }

  // Filter out projects with no URL or key
  const valid = projects.filter((p) => p.url && p.anonKey);
  const invalid = projects.filter((p) => !p.url || !p.anonKey);

  if (invalid.length > 0) {
    console.warn(
      `[CONFIG] Skipping ${invalid.length} project(s) with missing credentials: ${invalid
        .map((p) => p.name)
        .join(", ")}`
    );
  }

  console.log(`[CONFIG] ${valid.length} project(s) ready for keepalive`);
  return valid;
}

// ============================================================================
// RETRY ENGINE - Exponential backoff with jitter
// ============================================================================

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(url, options, maxRetries = 5) {
  let lastError;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 30000); // 30s timeout

      const response = await fetch(url, {
        ...options,
        signal: controller.signal,
      });

      clearTimeout(timeout);

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      return { success: true, status: response.status, attempt };
    } catch (err) {
      lastError = err;
      console.warn(
        `[RETRY] Attempt ${attempt}/${maxRetries} failed for ${url}: ${err.message}`
      );

      if (attempt < maxRetries) {
        // Exponential backoff: 2s, 4s, 8s, 16s + jitter (0-1s)
        const baseDelay = Math.pow(2, attempt) * 1000;
        const jitter = Math.random() * 1000;
        const delay = baseDelay + jitter;
        console.log(`[RETRY] Waiting ${Math.round(delay)}ms before retry...`);
        await sleep(delay);
      }
    }
  }

  return {
    success: false,
    error: lastError?.message || "Unknown error",
    attempt: maxRetries,
  };
}

// ============================================================================
// PING ENGINE - Hit each project's REST API
// ============================================================================

async function pingProject(project) {
  const startTime = Date.now();
  console.log(`\n[PING] Pinging ${project.name}...`);

  // Primary ping: query the REST API health check endpoint
  const restUrl = `${project.url}/rest/v1/products?select=id&limit=1`;
  const result = await fetchWithRetry(restUrl, {
    method: "GET",
    headers: {
      apikey: project.anonKey,
      Authorization: `Bearer ${project.anonKey}`,
    },
  });

  const duration = Date.now() - startTime;

  if (result.success) {
    console.log(
      `[PING] ${project.name} - OK (attempt ${result.attempt}, ${duration}ms)`
    );
  } else {
    console.error(
      `[PING] ${project.name} - FAILED after ${result.attempt} attempts: ${result.error}`
    );

    // Secondary ping: try the auth endpoint as fallback
    console.log(`[PING] Trying auth endpoint fallback for ${project.name}...`);
    const authUrl = `${project.url}/auth/v1/health`;
    const authResult = await fetchWithRetry(authUrl, {
      method: "GET",
      headers: {
        apikey: project.anonKey,
      },
    });

    if (authResult.success) {
      console.log(
        `[PING] ${project.name} - Auth endpoint OK (fallback succeeded)`
      );
      return {
        name: project.name,
        status: "ok-fallback",
        duration,
        attempts: result.attempt + authResult.attempt,
        error: null,
      };
    }
  }

  return {
    name: project.name,
    status: result.success ? "ok" : "failed",
    duration,
    attempts: result.attempt,
    error: result.success ? null : result.error,
  };
}

// ============================================================================
// NOTIFICATION SYSTEM
// ============================================================================

// Log results to a Supabase status table
async function logToSupabase(results, runId) {
  const { statusProjectUrl, statusProjectKey } = NOTIFICATION_CONFIG;
  if (!statusProjectUrl || !statusProjectKey) {
    console.log("[NOTIFY] Supabase status logging skipped (no credentials)");
    return;
  }

  try {
    const payload = results.map((r) => ({
      run_id: runId,
      project_name: r.name,
      status: r.status,
      duration_ms: r.duration,
      attempts: r.attempts,
      error_message: r.error,
      pinged_at: new Date().toISOString(),
    }));

    const response = await fetch(
      `${statusProjectUrl}/rest/v1/keepalive_log`,
      {
        method: "POST",
        headers: {
          apikey: statusProjectKey,
          Authorization: `Bearer ${statusProjectKey}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify(payload),
      }
    );

    if (response.ok) {
      console.log("[NOTIFY] Results logged to Supabase keepalive_log table");
    } else {
      console.warn(`[NOTIFY] Supabase log failed: HTTP ${response.status}`);
    }
  } catch (err) {
    console.warn(`[NOTIFY] Supabase log error: ${err.message}`);
  }
}

// Create a GitHub Issue on failure
async function createGitHubIssue(failures, runId) {
  const { githubToken, githubRepo } = NOTIFICATION_CONFIG;
  if (!githubToken) {
    console.log("[NOTIFY] GitHub Issue creation skipped (no token)");
    return;
  }

  try {
    const failureList = failures
      .map(
        (f) =>
          `- **${f.name}**: ${f.error} (${f.attempts} attempts, ${f.duration}ms)`
      )
      .join("\n");

    const body = `## Supabase Keepalive Failure Report

**Run ID:** \`${runId}\`
**Time:** ${new Date().toISOString()}
**Failed Projects:** ${failures.length}

### Failures:
${failureList}

### Action Required:
These projects may pause within 24-48 hours if not manually pinged.

1. Check if the project is already paused in the [Supabase Dashboard](https://supabase.com/dashboard)
2. If paused, restore it manually
3. Verify the API credentials in GitHub Secrets

---
*Auto-generated by supabase-keepalive*`;

    const response = await fetch(
      `https://api.github.com/repos/${githubRepo}/issues`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${githubToken}`,
          Accept: "application/vnd.github.v3+json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          title: `[KEEPALIVE FAILURE] ${failures.length} project(s) unreachable - ${new Date().toISOString().split("T")[0]}`,
          body,
          labels: ["keepalive-failure", "automated", "urgent"],
        }),
      }
    );

    if (response.ok) {
      const issue = await response.json();
      console.log(`[NOTIFY] GitHub Issue created: #${issue.number}`);
    } else {
      console.warn(`[NOTIFY] GitHub Issue creation failed: HTTP ${response.status}`);
    }
  } catch (err) {
    console.warn(`[NOTIFY] GitHub Issue error: ${err.message}`);
  }
}

// Send push notification via Pushover
async function sendPushNotification(failures, runId) {
  const { pushoverUserKey, pushoverAppToken } = NOTIFICATION_CONFIG;
  if (!pushoverUserKey || !pushoverAppToken) {
    console.log("[NOTIFY] Push notification skipped (no Pushover credentials)");
    return;
  }

  try {
    const failedNames = failures.map((f) => f.name).join(", ");
    const response = await fetch("https://api.pushover.net/1/messages.json", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: pushoverAppToken,
        user: pushoverUserKey,
        title: `KEEPALIVE FAILURE: ${failures.length} project(s)`,
        message: `Failed: ${failedNames}\nRun: ${runId}\nCheck GitHub Issues for details.`,
        priority: 1, // High priority
        sound: "siren",
      }),
    });

    if (response.ok) {
      console.log("[NOTIFY] Push notification sent via Pushover");
    } else {
      console.warn(`[NOTIFY] Pushover failed: HTTP ${response.status}`);
    }
  } catch (err) {
    console.warn(`[NOTIFY] Pushover error: ${err.message}`);
  }
}

// Send email notification via SendGrid (or Supabase Edge Function)
async function sendEmailNotification(failures, allResults, runId) {
  const { email } = NOTIFICATION_CONFIG;
  if (!email) {
    console.log("[NOTIFY] Email notification skipped (no email configured)");
    return;
  }

  // If SendGrid API key is available, use it directly
  const sendgridKey = process.env.SENDGRID_API_KEY;
  if (sendgridKey) {
    try {
      const failureList = failures
        .map((f) => `${f.name}: ${f.error} (${f.attempts} attempts)`)
        .join("\n  ");
      const successList = allResults
        .filter((r) => r.status !== "failed")
        .map((r) => `${r.name}: OK (${r.duration}ms)`)
        .join("\n  ");

      const response = await fetch("https://api.sendgrid.com/v3/mail/send", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${sendgridKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          personalizations: [{ to: [{ email }] }],
          from: { email: "keepalive@opensourceforall.com", name: "Supabase Keepalive" },
          subject: `[ALERT] Keepalive: ${failures.length} project(s) failed - ${new Date().toISOString().split("T")[0]}`,
          content: [
            {
              type: "text/plain",
              value: `Supabase Keepalive Failure Report\n\nRun ID: ${runId}\nTime: ${new Date().toISOString()}\n\nFAILED (${failures.length}):\n  ${failureList}\n\nSUCCESSFUL:\n  ${successList}\n\nAction: Check Supabase Dashboard and verify API credentials.`,
            },
          ],
        }),
      });

      if (response.ok || response.status === 202) {
        console.log(`[NOTIFY] Email sent to ${email} via SendGrid`);
      } else {
        console.warn(`[NOTIFY] SendGrid failed: HTTP ${response.status}`);
      }
    } catch (err) {
      console.warn(`[NOTIFY] Email error: ${err.message}`);
    }
  } else {
    console.log("[NOTIFY] Email skipped (no SENDGRID_API_KEY)");
  }
}

// ============================================================================
// MAIN EXECUTION
// ============================================================================

async function main() {
  const runId = `ka-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  console.log("=".repeat(60));
  console.log("  SUPABASE KEEPALIVE - OpenSourcePatents LLC");
  console.log(`  Run ID: ${runId}`);
  console.log(`  Time: ${new Date().toISOString()}`);
  console.log("=".repeat(60));

  // Resolve projects from all config sources
  const projects = resolveProjects();

  if (projects.length === 0) {
    console.error("\n[FATAL] No valid projects found. Check your configuration.");
    console.error("Set up credentials via:");
    console.error("  1. config/projects.json");
    console.error("  2. SUPABASE_PROJECTS environment variable");
    console.error("  3. Individual env vars (e.g., CONGRESSWATCH_SUPABASE_URL)");
    process.exit(1);
  }

  // Ping all projects concurrently
  console.log(`\n[RUN] Pinging ${projects.length} projects...`);
  const results = await Promise.all(projects.map(pingProject));

  // Separate successes and failures
  const successes = results.filter((r) => r.status !== "failed");
  const failures = results.filter((r) => r.status === "failed");

  // Print summary
  console.log("\n" + "=".repeat(60));
  console.log("  RESULTS SUMMARY");
  console.log("=".repeat(60));
  console.log(`  Total:    ${results.length}`);
  console.log(`  Success:  ${successes.length}`);
  console.log(`  Failed:   ${failures.length}`);
  console.log("");

  for (const r of results) {
    const icon = r.status === "failed" ? "X" : "OK";
    const extra = r.error ? ` | Error: ${r.error}` : "";
    console.log(
      `  [${icon}] ${r.name.padEnd(20)} ${r.duration}ms (${r.attempts} attempt${r.attempts > 1 ? "s" : ""})${extra}`
    );
  }

  // Always log to Supabase (success or failure)
  await logToSupabase(results, runId);

  // On failure: fire all notification channels
  if (failures.length > 0) {
    console.log("\n[NOTIFY] Triggering failure notifications...");

    await Promise.allSettled([
      createGitHubIssue(failures, runId),
      sendPushNotification(failures, runId),
      sendEmailNotification(failures, results, runId),
    ]);

    console.log("\n[EXIT] Exiting with code 1 (failures detected)");
    process.exit(1);
  }

  console.log("\n[EXIT] All projects healthy. Exiting with code 0.");
  process.exit(0);
}

// Run it
main().catch((err) => {
  console.error(`[FATAL] Unhandled error: ${err.message}`);
  console.error(err.stack);
  process.exit(1);
});
