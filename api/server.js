// api/server.js
// Express API server — receives job URLs from n8n/Telegram and triggers the agent.

import 'dotenv/config';
import express       from 'express';
import { spawn }     from 'child_process';
import path          from 'path';
import fs            from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const app  = express();
const PORT = process.env.PORT || 3000;

// ── In-memory status store (MVP — no DB) ──────────────────────────────────
const statusStore = new Map();
// { jobUrl -> { status, startedAt, log: [] } }

app.use(express.json());

// ── Request logger ─────────────────────────────────────────────────────────
app.use((req, _res, next) => {
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.path}`);
    next();
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /apply
// Body: { "job_url": "https://..." }
// Spawns the agent as a child process and returns immediately.
// ─────────────────────────────────────────────────────────────────────────────
const activeProcesses = new Map();

app.post('/apply', (req, res) => {
    const { job_url, jobId, sessionId } = req.body;

    if (!job_url) {
        return res.status(400).json({ error: 'job_url is required' });
    }

    const actualSessionId = sessionId || `session_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const actualJobId = jobId || `job_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    // Check if already running for this URL
    const existing = statusStore.get(job_url);
    if (existing && existing.status === 'running') {
        return res.status(409).json({
            status: 'already_running',
            message: 'An application for this URL is already in progress'
        });
    }

    // Initialize status
    statusStore.set(job_url, {
        status:    'running',
        startedAt: new Date().toISOString(),
        sessionId: actualSessionId,
        jobId:     actualJobId,
        log:       [`[${new Date().toISOString()}] Application started`]
    });

    // Spawn agent as child process (non-blocking)
    const agentPath = path.join(ROOT, 'agent', 'apply.js');
    const child = spawn('node', [
        agentPath, 
        job_url, 
        '--sessionId', actualSessionId, 
        '--jobId', actualJobId
    ], {
        cwd:   ROOT,
        stdio: ['pipe', 'pipe', 'pipe'],
        env:   { ...process.env }
    });

    activeProcesses.set(actualSessionId, child);

    // Stream stdout to status log
    child.stdout.on('data', data => {
        const lines = data.toString().split('\n').filter(l => l.trim());
        const entry = statusStore.get(job_url);
        if (entry) {
            entry.log.push(...lines);
            // Keep last 200 lines
            if (entry.log.length > 200) entry.log = entry.log.slice(-200);
        }
        lines.forEach(l => console.log(`[agent] ${l}`));
    });

    child.stderr.on('data', data => {
        const lines = data.toString().split('\n').filter(l => l.trim());
        const entry = statusStore.get(job_url);
        if (entry) entry.log.push(...lines.map(l => `[ERR] ${l}`));
        lines.forEach(l => console.error(`[agent] ${l}`));
    });

    child.on('close', code => {
        activeProcesses.delete(actualSessionId);
        const entry = statusStore.get(job_url);
        if (entry) {
            entry.status      = code === 0 ? 'completed' : 'error';
            entry.completedAt = new Date().toISOString();
            entry.exitCode    = code;
            entry.log.push(`[${new Date().toISOString()}] Process exited with code ${code}`);
        }
        console.log(`[api] Agent exited with code ${code} for: ${job_url}`);
    });

    child.on('error', err => {
        activeProcesses.delete(actualSessionId);
        const entry = statusStore.get(job_url);
        if (entry) {
            entry.status = 'error';
            entry.error  = err.message;
        }
        console.error('[api] Failed to spawn agent:', err.message);
    });

    return res.json({ status: 'started', job_url, sessionId: actualSessionId, jobId: actualJobId });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /resume
// Body: { "sessionId": "...", "response": "..." }
// Resumes the specified or latest running application.
// ─────────────────────────────────────────────────────────────────────────────
app.post('/resume', (req, res) => {
    const { sessionId, response } = req.body;

    let targetSessionId = sessionId;
    if (!targetSessionId) {
        // Fall back to the latest active session
        const keys = Array.from(activeProcesses.keys());
        if (keys.length > 0) {
            targetSessionId = keys[keys.length - 1];
        }
    }

    if (!targetSessionId) {
        return res.status(400).json({ error: 'No active session found' });
    }

    const child = activeProcesses.get(targetSessionId);
    if (!child) {
        return res.status(404).json({ error: `Session ${targetSessionId} is not active` });
    }

    if (response === undefined || response === null) {
        return res.status(400).json({ error: 'response is required' });
    }

    console.log(`[api] Resuming session ${targetSessionId} with response: ${response}`);
    child.stdin.write(response + '\n');

    return res.json({ status: 'resumed', sessionId: targetSessionId });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /state
// Reads the current conversation state storage file.
// ─────────────────────────────────────────────────────────────────────────────
app.get('/state', (req, res) => {
    try {
        const statePath = path.join(ROOT, 'data', 'conversation-state.json');
        if (fs.existsSync(statePath)) {
            const data = fs.readFileSync(statePath, 'utf8');
            return res.json(JSON.parse(data));
        }
        return res.status(404).json({ error: 'No conversation state found' });
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /status?url=<job_url>
// Returns the current status of a running or completed application.
// ─────────────────────────────────────────────────────────────────────────────
app.get('/status', (req, res) => {
    const { url } = req.query;

    if (!url) {
        // Return all statuses if no URL provided
        const all = Object.fromEntries(
            [...statusStore.entries()].map(([k, v]) => [k, {
                status:    v.status,
                startedAt: v.startedAt,
                completedAt: v.completedAt
            }])
        );
        return res.json(all);
    }

    const entry = statusStore.get(url);
    if (!entry) {
        return res.status(404).json({ error: 'No application found for this URL' });
    }

    return res.json(entry);
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /health
// ─────────────────────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ── Start server ───────────────────────────────────────────────────────────
app.listen(PORT, () => {
    console.log(`\n🤖 Job Application Bot API`);
    console.log(`   Listening on http://localhost:${PORT}`);
    console.log(`   POST /apply   — start an application`);
    console.log(`   GET  /status  — check status`);
    console.log(`   GET  /health  — health check\n`);
});
