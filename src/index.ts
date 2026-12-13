// src/index.ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { google } from "googleapis";
import type { tasks_v1 } from "googleapis";
import { CodeChallengeMethod, OAuth2Client } from "google-auth-library";
import * as http from "http";
import dotenv from "dotenv";
import { randomBytes } from "crypto";
import { promises as fs } from "fs";
import * as path from "path";
import * as os from "os";
import { fileURLToPath } from "url";

// Load environment variables. Resolve .env relative to this module rather than
// the process working directory: MCP clients spawn the server with the client's
// own cwd, so a bare dotenv.config() finds nothing.
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(packageRoot, ".env"), quiet: true });
dotenv.config({ quiet: true }); // also honour a .env in the caller's cwd, if any

// Constants
const SCOPES = ["https://www.googleapis.com/auth/tasks"];
const REDIRECT_PORT = 3000;

// Type definitions
interface StoredCredentials {
  access_token: string;
  refresh_token?: string;
  expiry_date?: number;
  token_type?: string;
  scope?: string;
}

// Environment variable validation
function validateEnvironment(): { clientId: string; clientSecret: string; redirectUri: string } {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const redirectUri = process.env.GOOGLE_REDIRECT_URI || `http://localhost:${REDIRECT_PORT}/oauth2callback`;

  if (!clientId) {
    throw new Error(
      'Missing required environment variable: GOOGLE_CLIENT_ID\n' +
      'Please set this variable before starting the server.'
    );
  }

  if (!clientSecret) {
    throw new Error(
      'Missing required environment variable: GOOGLE_CLIENT_SECRET\n' +
      'Please set this variable before starting the server.'
    );
  }

  // Validate client ID format (should be reasonably long)
  if (clientId.length < 10) {
    throw new Error('GOOGLE_CLIENT_ID appears to be invalid (too short)');
  }

  // Validate redirect URI format
  try {
    new URL(redirectUri);
  } catch {
    throw new Error(`Invalid redirect URI format: ${redirectUri}`);
  }

  return { clientId, clientSecret, redirectUri };
}

// Validate environment variables at startup
const { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, redirectUri: REDIRECT_URI } = validateEnvironment();

// Create server instance
const server = new McpServer({
  name: "google-tasks",
  version: "1.0.0",
});

// Google OAuth setup
const oauth2Client = new OAuth2Client(
  CLIENT_ID,
  CLIENT_SECRET,
  REDIRECT_URI
);

// Load saved credentials if any
let credentials: StoredCredentials | null = null;

// Get credentials file path
function getCredentialsPath(): string {
  const homeDir = os.homedir();
  const configDir = path.join(homeDir, '.config', 'google-tasks-mcp');
  return path.join(configDir, 'credentials.json');
}

// Save credentials to disk
async function saveCredentials(creds: StoredCredentials): Promise<void> {
  try {
    const credsPath = getCredentialsPath();
    const credsDir = path.dirname(credsPath);
    
    // Ensure directory exists
    await fs.mkdir(credsDir, { recursive: true });
    
    // Save credentials (with restricted permissions)
    await fs.writeFile(credsPath, JSON.stringify(creds, null, 2), { mode: 0o600 });
  } catch (error) {
    console.error('Error saving credentials:', error);
    // Don't throw - authentication should still work even if save fails
  }
}

// Load credentials from disk
async function loadCredentials(): Promise<StoredCredentials | null> {
  try {
    const credsPath = getCredentialsPath();
    const data = await fs.readFile(credsPath, 'utf-8');
    const creds = JSON.parse(data) as StoredCredentials;
    
    // Validate that we have required fields
    if (!creds.access_token) {
      return null;
    }
    
    return creds;
  } catch (error) {
    // File doesn't exist or can't be read - that's okay
    return null;
  }
}

// Bootstrap credentials from a GOOGLE_REFRESH_TOKEN in the environment.
// Used when no credentials file exists yet (fresh machine, or the file was
// cleared) so the server does not need an interactive browser flow.
async function bootstrapFromEnvRefreshToken(): Promise<boolean> {
  const refreshToken = process.env.GOOGLE_REFRESH_TOKEN;
  if (!refreshToken) {
    return false;
  }

  try {
    oauth2Client.setCredentials({ refresh_token: refreshToken });
    const { credentials: newCredentials } = await oauth2Client.refreshAccessToken();
    credentials = {
      ...newCredentials,
      refresh_token: refreshToken, // Preserve refresh token
    } as StoredCredentials;

    oauth2Client.setCredentials(credentials);
    await saveCredentials(credentials);
    return true;
  } catch (error: any) {
    console.error('Could not authenticate with GOOGLE_REFRESH_TOKEN:', error?.message);
    credentials = null;
    return false;
  }
}

// Initialize credentials on startup
async function initializeCredentials(): Promise<void> {
  const savedCreds = await loadCredentials();
  if (!savedCreds) {
    await bootstrapFromEnvRefreshToken();
    return;
  }

  if (savedCreds) {
    credentials = savedCreds;
    oauth2Client.setCredentials(credentials);
    
    // Try to refresh token if it's expired
    try {
      await ensureValidToken();
      // Save updated credentials if they were refreshed
      if (credentials) {
        await saveCredentials(credentials);
      }
    } catch (error: any) {
      // Only wipe credentials on definitive auth revocation (invalid_grant).
      // Transient errors (network, timeout, 5xx) should NOT destroy saved creds.
      const isAuthRevoked = error?.response?.data?.error === 'invalid_grant'
        || error?.message?.includes('invalid_grant')
        || error?.code === 401;

      if (isAuthRevoked) {
        console.error('Refresh token revoked — clearing credentials:', error?.message);
        credentials = null;
        try {
          await fs.unlink(getCredentialsPath());
        } catch {
          // Ignore errors deleting file
        }
      } else {
        // Keep credentials in memory (and on disk) — the refresh token is likely still valid.
        // The next API call will retry via ensureValidToken().
        console.error('Transient token refresh error on startup (credentials preserved):', error?.message);
      }
    }
  }
}

// HTML sanitization helper
function escapeHtml(unsafe: string): string {
  return unsafe
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// Token refresh logic
let refreshInFlight: Promise<void> | null = null;

async function ensureValidToken(): Promise<void> {
  if (!credentials) {
    throw new Error('Not authenticated');
  }

  // Check if token is expired or about to expire (within 5 minutes)
  const now = Date.now();
  const expiryBuffer = 5 * 60 * 1000; // 5 minutes

  if (credentials.expiry_date && credentials.expiry_date <= now + expiryBuffer) {
    // Concurrent tool calls share one refresh instead of each starting their own.
    refreshInFlight ??= refreshCredentials().finally(() => {
      refreshInFlight = null;
    });
    await refreshInFlight;
  }
}

async function refreshCredentials(): Promise<void> {
  const refreshToken = credentials?.refresh_token;
  if (!refreshToken) {
    throw new Error('Token expired and no refresh token available');
  }

  oauth2Client.setCredentials({ refresh_token: refreshToken });

  const { credentials: newCredentials } = await oauth2Client.refreshAccessToken();
  credentials = {
    ...newCredentials,
    refresh_token: refreshToken, // Preserve refresh token
  } as StoredCredentials;

  oauth2Client.setCredentials(credentials);

  // Save refreshed credentials to disk
  await saveCredentials(credentials);
}

// Current port in use (dynamic)
let currentRedirectPort = REDIRECT_PORT;

// Initialize Google Tasks client
const tasks = google.tasks({ version: 'v1', auth: oauth2Client });

// Authentication server reference
let authServer: http.Server | null = null;

async function listAllTaskLists(): Promise<tasks_v1.Schema$TaskList[]> {
  const taskLists: tasks_v1.Schema$TaskList[] = [];
  let pageToken: string | undefined;

  do {
    const response = await tasks.tasklists.list({
      maxResults: 100,
      pageToken,
    });
    taskLists.push(...(response.data.items || []));
    pageToken = response.data.nextPageToken || undefined;
  } while (pageToken);

  return taskLists;
}

async function listAllTasks(args: {
  tasklist: string;
  showCompleted?: boolean;
  showHidden?: boolean;
  showDeleted?: boolean;
}): Promise<tasks_v1.Schema$Task[]> {
  const allTasks: tasks_v1.Schema$Task[] = [];
  let pageToken: string | undefined;

  do {
    const response = await tasks.tasks.list({
      tasklist: args.tasklist,
      showCompleted: args.showCompleted,
      showHidden: args.showHidden,
      showDeleted: args.showDeleted,
      maxResults: 100,
      pageToken,
    });
    allTasks.push(...(response.data.items || []));
    pageToken = response.data.nextPageToken || undefined;
  } while (pageToken);

  return allTasks;
}

// Helper function to check if authenticated
function isAuthenticated() {
  return credentials !== null;
}

// Enhanced Zod validation schemas
const TaskListIdSchema = z.string()
  .min(1, "Task list ID cannot be empty")
  .max(200, "Task list ID too long")
  .regex(/^[a-zA-Z0-9_-]+$/, "Invalid task list ID format");

const TaskIdSchema = z.string()
  .min(1, "Task ID cannot be empty")
  .max(200, "Task ID too long")
  .regex(/^[a-zA-Z0-9_-]+$/, "Invalid task ID format");

const TaskTitleSchema = z.string()
  .min(1, "Task title cannot be empty")
  .max(1024, "Task title exceeds maximum length")
  .trim();

const TaskNotesSchema = z.string()
  .max(8192, "Notes exceed maximum length")
  .optional();

const Rfc3339DateSchema = z.string()
  .regex(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/,
    "Due date must be in RFC 3339 format (e.g., 2025-03-19T12:00:00Z)"
  )
  .refine(
    (date) => !isNaN(Date.parse(date)),
    "Invalid date value"
  )
  .optional();

// The sign-in started by 'authenticate': its state and PKCE verifier.
// Cleared once a code has been exchanged.
let pendingAuth: { state: string; codeVerifier: string } | null = null;

function closeAuthServer() {
  if (authServer) {
    try {
      authServer.close();
    } catch (error) {
      console.error('Error closing auth server:', error);
    }
    authServer = null;
  }
}

// Exchange an authorization code for tokens and save them.
async function completeAuth(code: string): Promise<void> {
  if (!pendingAuth) {
    throw new Error("No sign-in in progress. Run the 'authenticate' tool first.");
  }
  const { tokens } = await oauth2Client.getToken({
    code,
    codeVerifier: pendingAuth.codeVerifier,
  });
  pendingAuth = null;
  oauth2Client.setCredentials(tokens);
  credentials = tokens as StoredCredentials;
  await saveCredentials(credentials);
}

// Authentication tool
server.registerTool(
  "authenticate",
  {
    title: "Authenticate with Google Tasks",
    description: "Get URL to authenticate with Google Tasks",
    inputSchema: z.object({}),
  },
  async () => {
    // Make sure any previous server is closed
    closeAuthServer();

    // Determine host and port from redirect URI
    const redirectUrl = new URL(REDIRECT_URI);
    const defaultPort = redirectUrl.port ? parseInt(redirectUrl.port, 10) : REDIRECT_PORT;
    // Listen only on the redirect host, not every interface. URL keeps IPv6
    // brackets; listen() wants them bare.
    const listenHost = redirectUrl.hostname.replace(/^\[(.*)\]$/, '$1');

    // Use the configured redirect URI port (no dynamic port changes to avoid OAuth mismatch)
    currentRedirectPort = defaultPort;

    // state ties the callback to this sign-in; PKCE ties the code to this server.
    const { codeVerifier, codeChallenge } = await oauth2Client.generateCodeVerifierAsync();
    const state = randomBytes(32).toString('hex');
    pendingAuth = { state, codeVerifier };

    // Create the temporary HTTP server for OAuth callback
    authServer = http.createServer(async (req, res) => {
      const sendPage = (status: number, title: string, message: string) => {
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<h1>${title}</h1>\n<p>${message}</p>\n`);
      };

      const reqUrl = new URL(req.url || '/', REDIRECT_URI);
      if (reqUrl.pathname !== redirectUrl.pathname) {
        res.writeHead(404);
        res.end();
        return;
      }

      if (!pendingAuth || reqUrl.searchParams.get('state') !== pendingAuth.state) {
        sendPage(400, 'Authentication Failed',
          "This sign-in link is stale or wasn't started by this server. Run the authenticate tool again.");
        return;
      }

      const code = reqUrl.searchParams.get('code');
      if (!code) {
        const reason = reqUrl.searchParams.get('error') || 'no authorization code received';
        sendPage(400, 'Authentication Failed',
          `Google returned: ${escapeHtml(reason)}. Run the authenticate tool again.`);
        return;
      }

      try {
        await completeAuth(code);
        console.error('✅ Authenticated with Google Tasks');
        sendPage(200, 'Authenticated', 'Google Tasks is connected. You can close this window.');
        closeAuthServer();
      } catch (error) {
        console.error('Error during authentication:', error);
        const errorMessage = escapeHtml(error instanceof Error ? error.message : String(error));
        sendPage(500, 'Authentication Error', errorMessage);
      }
    });

    // Start the server on the configured port.
    // listen() reports EADDRINUSE as an async 'error' event, not a throw. With no
    // listener attached that is an unhandled 'error' and Node kills the process —
    // taking the whole MCP server down mid-session. The port is fixed (the redirect
    // URI is registered server-side, so we cannot fall back to another port); await
    // the bind and surface the failure as a normal tool error instead.
    const srv = authServer;
    try {
      await new Promise<void>((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(currentRedirectPort, listenHost, () => {
          srv.off('error', reject);
          srv.on('error', (e) => console.error('OAuth callback server error:', e));
          resolve();
        });
      });
    } catch (e: any) {
      authServer = null;
      pendingAuth = null;
      try { srv.close(); } catch {}
      const detail =
        e?.code === 'EADDRINUSE'
          ? `OAuth callback port ${currentRedirectPort} is already in use, so authentication cannot start.\n\n` +
            `Another Claude Code session most likely has an unfinished Google Tasks auth flow holding it. ` +
            `Finish or abandon that flow (or close that session), then run 'authenticate' again.`
          : `Could not open OAuth callback port ${currentRedirectPort}: ${e instanceof Error ? e.message : String(e)}`;
      console.error(detail);
      return { isError: true, content: [{ type: "text" as const, text: detail }] };
    }
    console.error(`Temporary authentication server running at ${redirectUrl.origin}/`);
    console.error('Waiting for authentication...');

    // Generate the auth URL using the configured OAuth client (with matching redirect URI)
    const authUrl = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      scope: SCOPES,
      // Force approval prompt to always get a refresh token
      prompt: 'consent',
      state,
      code_challenge_method: CodeChallengeMethod.S256,
      code_challenge: codeChallenge,
    });

    return {
      content: [
        {
          type: "text",
          text:
            `Please visit this URL to authenticate with Google Tasks:\n\n${authUrl}\n\n` +
            `Once you approve access, the page confirms the connection and you're done. ` +
            `If the page can't load (for example, the server runs on another machine), copy the ` +
            `'code' value from the browser's address bar and pass it to the 'set-auth-code' tool.`,
        },
      ],
    };
  }
);

// Set authentication code tool: fallback for when the callback page can't be reached
server.registerTool(
  "set-auth-code",
  {
    title: "Set Authentication Code",
    description: "Finish signing in with the code from the OAuth redirect URL. Only needed if the callback page couldn't load.",
    inputSchema: z.object({
      code: z.string().min(1, "Code cannot be empty").describe("The 'code' value from the OAuth redirect URL"),
    }),
  },
  async ({ code }: { code: string }) => {
    if (!pendingAuth && isAuthenticated()) {
      return {
        content: [{ type: "text", text: "Already authenticated. You can use the Google Tasks tools." }],
      };
    }

    try {
      await completeAuth(code);
      closeAuthServer();

      return {
        content: [
          {
            type: "text",
            text: "Authentication successful! You can now use the Google Tasks tools.",
          },
        ],
      };
    } catch (error) {
      console.error('Error retrieving access token:', error);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Authentication failed: ${error}`,
          },
        ],
      };
    }
  }
);

// Task List Tools
// 1. List all task lists
const listTasklistsSchema = z.object({});
server.registerTool(
  "list-tasklists",
  {
    title: "List Task Lists",
    description: "List all task lists",
    inputSchema: listTasklistsSchema,
  },
  async (args: z.infer<typeof listTasklistsSchema>) => {
    if (!isAuthenticated()) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Not authenticated. Please use the 'authenticate' tool first.",
          },
        ],
      };
    }

    try {
      await ensureValidToken();
      const taskLists = await listAllTaskLists();

      if (taskLists.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "No task lists found.",
            },
          ],
        };
      }

      const formattedLists = taskLists.map((list) => ({
        id: list.id,
        title: list.title,
        updated: list.updated,
      }));

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(formattedLists, null, 2),
          },
        ],
      };
    } catch (error) {
      console.error("Error listing task lists:", error);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error listing task lists: ${error}`,
          },
        ],
      };
    }
  }
);

// 2. Get task list by ID
const getTasklistSchema = z.object({
  tasklist: TaskListIdSchema.describe("Task list ID"),
});
server.registerTool(
  "get-tasklist",
  {
    title: "Get Task List",
    description: "Get a task list by ID",
    inputSchema: getTasklistSchema,
  },
  async (args: z.infer<typeof getTasklistSchema>) => {
    if (!isAuthenticated()) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Not authenticated. Please use the 'authenticate' tool first.",
          },
        ],
      };
    }

    try {
      await ensureValidToken();
      const response = await tasks.tasklists.get({
        tasklist: args.tasklist,
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(response.data, null, 2),
          },
        ],
      };
    } catch (error) {
      console.error("Error getting task list:", error);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error getting task list: ${error}`,
          },
        ],
      };
    }
  }
);

// 3. Create a new task list
const createTasklistSchema = z.object({
  title: TaskTitleSchema.describe("Title of the new task list"),
});
async function createTaskList(args: z.infer<typeof createTasklistSchema>) {
  await ensureValidToken();
  const response = await tasks.tasklists.insert({
    requestBody: {
      title: args.title,
    },
  });

  return {
    content: [
      {
        type: "text" as const,
        text: `Task list created successfully:\n\n${JSON.stringify(
          response.data,
          null,
          2
        )}`,
      },
    ],
  };
}
server.registerTool(
  "create-tasklist",
  {
    title: "Create Task List",
    description: "Create a new task list",
    inputSchema: createTasklistSchema,
  },
  async (args: z.infer<typeof createTasklistSchema>) => {
    if (!isAuthenticated()) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Not authenticated. Please use the 'authenticate' tool first.",
          },
        ],
      };
    }

    try {
      return (await createTaskList(args)) as {
        content: Array<{ type: "text"; text: string }>;
      };
    } catch (error) {
      console.error("Error creating task list:", error);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error creating task list: ${error}`,
          },
        ],
      };
    }
  }
);

// 4. Update a task list
const updateTasklistSchema = z.object({
  tasklist: TaskListIdSchema.describe("Task list ID"),
  title: TaskTitleSchema.describe("New title for the task list"),
});
server.registerTool(
  "update-tasklist",
  {
    title: "Update Task List",
    description: "Update an existing task list",
    inputSchema: updateTasklistSchema,
  },
  async (args: z.infer<typeof updateTasklistSchema>) => {
    if (!isAuthenticated()) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Not authenticated. Please use the 'authenticate' tool first.",
          },
        ],
      };
    }

    try {
      await ensureValidToken();
      const response = await tasks.tasklists.patch({
        tasklist: args.tasklist,
        requestBody: { title: args.title },
      });

      return {
        content: [
          {
            type: "text",
            text: `Task list updated successfully:\n\n${JSON.stringify(
              response.data,
              null,
              2
            )}`,
          },
        ],
      };
    } catch (error) {
      console.error("Error updating task list:", error);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error updating task list: ${error}`,
          },
        ],
      };
    }
  }
);

// 5. Delete a task list
const deleteTasklistSchema = z.object({
  tasklist: TaskListIdSchema.describe("Task list ID to delete"),
});
server.registerTool(
  "delete-tasklist",
  {
    title: "Delete Task List",
    description: "Delete a task list",
    inputSchema: deleteTasklistSchema,
  },
  async (args: z.infer<typeof deleteTasklistSchema>) => {
    if (!isAuthenticated()) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Not authenticated. Please use the 'authenticate' tool first.",
          },
        ],
      };
    }

    try {
      await ensureValidToken();
      await tasks.tasklists.delete({
        tasklist: args.tasklist,
      });

      return {
        content: [
          {
            type: "text",
            text: `Task list with ID '${args.tasklist}' was successfully deleted.`,
          },
        ],
      };
    } catch (error) {
      console.error("Error deleting task list:", error);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error deleting task list: ${error}`,
          },
        ],
      };
    }
  }
);

// Task Tools
// 1. List tasks in a task list
const listTasksSchema = z.object({
  tasklist: TaskListIdSchema.describe("Task list ID"),
  showCompleted: z
    .boolean()
    .optional()
    .describe("Whether to include completed tasks"),
  showHidden: z
    .boolean()
    .optional()
    .describe("Whether to include hidden tasks"),
  showDeleted: z
    .boolean()
    .optional()
    .describe("Whether to include deleted tasks"),
});
server.registerTool(
  "list-tasks",
  {
    title: "List Tasks",
    description: "List all tasks in a task list, including parent task IDs and sibling positions",
    inputSchema: listTasksSchema,
  },
  async (args: z.infer<typeof listTasksSchema>) => {
    if (!isAuthenticated()) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Not authenticated. Please use the 'authenticate' tool first.",
          },
        ],
      };
    }

    try {
      await ensureValidToken();
      const tasksResponse = await listAllTasks({
        tasklist: args.tasklist,
        showCompleted: args.showCompleted ?? true,
        showHidden: args.showHidden ?? false,
        showDeleted: args.showDeleted ?? false,
      });

      if (tasksResponse.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "No tasks found in this list.",
            },
          ],
        };
      }

      const formattedTasks = tasksResponse.map((task) => ({
        id: task.id,
        title: task.title,
        status: task.status,
        due: task.due,
        notes: task.notes,
        completed: task.completed,
        parent: task.parent,
        position: task.position,
      }));

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(formattedTasks, null, 2),
          },
        ],
      };
    } catch (error) {
      console.error("Error listing tasks:", error);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error listing tasks: ${error}`,
          },
        ],
      };
    }
  }
);

// 2. Get a specific task
const getTaskSchema = z.object({
  tasklist: TaskListIdSchema.describe("Task list ID"),
  task: TaskIdSchema.describe("Task ID"),
});
server.registerTool(
  "get-task",
  {
    title: "Get Task",
    description: "Get a specific task by ID",
    inputSchema: getTaskSchema,
  },
  async (args: z.infer<typeof getTaskSchema>) => {
    if (!isAuthenticated()) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Not authenticated. Please use the 'authenticate' tool first.",
          },
        ],
      };
    }

    try {
      await ensureValidToken();
      const response = await tasks.tasks.get({
        tasklist: args.tasklist,
        task: args.task,
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(response.data, null, 2),
          },
        ],
      };
    } catch (error) {
      console.error("Error getting task:", error);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error getting task: ${error}`,
          },
        ],
      };
    }
  }
);

// 3. Create a new task
const createTaskSchema = z.object({
  tasklist: TaskListIdSchema.describe("Task list ID"),
  title: TaskTitleSchema.describe("Title of the task"),
  notes: TaskNotesSchema.describe("Notes for the task"),
  due: Rfc3339DateSchema.describe("Due date in RFC 3339 format (e.g., 2025-03-19T12:00:00Z)"),
  parent: TaskIdSchema.optional().describe("Parent task ID; omit to create a top-level task"),
  previous: TaskIdSchema.optional().describe("Previous sibling task ID under the same parent (or at the top level); omit to insert first"),
});
server.registerTool(
  "create-task",
  {
    title: "Create Task",
    description: "Create a new task in a task list, optionally as a subtask or after a sibling",
    inputSchema: createTaskSchema,
  },
  async (args: z.infer<typeof createTaskSchema>) => {
    if (!isAuthenticated()) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Not authenticated. Please use the 'authenticate' tool first.",
          },
        ],
      };
    }

    try {
      await ensureValidToken();
      const requestBody: {
        title: string;
        status: string;
        notes?: string;
        due?: string;
      } = {
        title: args.title,
        status: "needsAction",
      };

      if (args.notes) requestBody.notes = args.notes;
      if (args.due) requestBody.due = args.due;

      const response = await tasks.tasks.insert({
        tasklist: args.tasklist,
        parent: args.parent,
        previous: args.previous,
        requestBody,
      });

      return {
        content: [
          {
            type: "text",
            text: `Task created successfully:\n\n${JSON.stringify(
              response.data,
              null,
              2
            )}`,
          },
        ],
      };
    } catch (error) {
      console.error("Error creating task:", error);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error creating task: ${error}`,
          },
        ],
      };
    }
  }
);

// 4. Update a task
const updateTaskSchema = z.object({
  tasklist: TaskListIdSchema.describe("Task list ID"),
  task: TaskIdSchema.describe("Task ID"),
  title: TaskTitleSchema.optional().describe("New title for the task"),
  notes: TaskNotesSchema.describe("New notes for the task"),
  status: z
    .enum(["needsAction", "completed"])
    .optional()
    .describe("Status of the task"),
  due: Rfc3339DateSchema
    .nullable()
    .describe("Due date in RFC 3339 format (e.g., 2025-03-19T12:00:00Z); pass null to clear it"),
});
server.registerTool(
  "update-task",
  {
    title: "Update Task",
    description: "Update an existing task",
    inputSchema: updateTaskSchema,
  },
  async (args: z.infer<typeof updateTaskSchema>) => {
    if (!isAuthenticated()) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Not authenticated. Please use the 'authenticate' tool first.",
          },
        ],
      };
    }

    try {
      await ensureValidToken();

      // Patch only the fields the caller set, so edits made elsewhere since the
      // last read aren't overwritten.
      const requestBody: tasks_v1.Schema$Task = {};
      if (args.title !== undefined) requestBody.title = args.title;
      if (args.notes !== undefined) requestBody.notes = args.notes;
      if (args.due !== undefined) requestBody.due = args.due;
      if (args.status !== undefined) {
        requestBody.status = args.status;
        // Reopening a task needs the completion date cleared too.
        if (args.status === "needsAction") requestBody.completed = null;
      }

      const response = await tasks.tasks.patch({
        tasklist: args.tasklist,
        task: args.task,
        requestBody,
      });

      return {
        content: [
          {
            type: "text",
            text: `Task updated successfully:\n\n${JSON.stringify(
              response.data,
              null,
              2
            )}`,
          },
        ],
      };
    } catch (error) {
      console.error("Error updating task:", error);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error updating task: ${error}`,
          },
        ],
      };
    }
  }
);

// 5. Delete a task
const deleteTaskSchema = z.object({
  tasklist: TaskListIdSchema.describe("Task list ID"),
  task: TaskIdSchema.describe("Task ID to delete"),
});
server.registerTool(
  "delete-task",
  {
    title: "Delete Task",
    description: "Delete a task",
    inputSchema: deleteTaskSchema,
  },
  async (args: z.infer<typeof deleteTaskSchema>) => {
    if (!isAuthenticated()) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Not authenticated. Please use the 'authenticate' tool first.",
          },
        ],
      };
    }

    try {
      await ensureValidToken();
      await tasks.tasks.delete({
        tasklist: args.tasklist,
        task: args.task,
      });

      return {
        content: [
          {
            type: "text",
            text: `Task with ID '${args.task}' was successfully deleted.`,
          },
        ],
      };
    } catch (error) {
      console.error("Error deleting task:", error);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error deleting task: ${error}`,
          },
        ],
      };
    }
  }
);

// 6. Complete a task
const completeTaskSchema = z.object({
  tasklist: TaskListIdSchema.describe("Task list ID"),
  task: TaskIdSchema.describe("Task ID to mark as completed"),
});
server.registerTool(
  "complete-task",
  {
    title: "Complete Task",
    description: "Mark a task as completed",
    inputSchema: completeTaskSchema,
  },
  async (args: z.infer<typeof completeTaskSchema>) => {
    if (!isAuthenticated()) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Not authenticated. Please use the 'authenticate' tool first.",
          },
        ],
      };
    }

    try {
      await ensureValidToken();
      const response = await tasks.tasks.patch({
        tasklist: args.tasklist,
        task: args.task,
        requestBody: {
          status: "completed",
          completed: new Date().toISOString(),
        },
      });

      return {
        content: [
          {
            type: "text",
            text: `Task marked as completed:\n\n${JSON.stringify(
              response.data,
              null,
              2
            )}`,
          },
        ],
      };
    } catch (error) {
      console.error("Error completing task:", error);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error completing task: ${error}`,
          },
        ],
      };
    }
  }
);

// 7. Move a task
const moveTaskSchema = z.object({
  tasklist: TaskListIdSchema.describe("Current task list ID"),
  task: TaskIdSchema.describe("Task ID to move"),
  parent: TaskIdSchema.optional().describe("New parent task ID; omit to move to the top level (must be in the destination list if destinationTasklist is specified)"),
  previous: TaskIdSchema
    .optional()
    .describe("Previous sibling task ID under the target parent; omit to move to the first position (must be in the destination list if destinationTasklist is specified)"),
  destinationTasklist: TaskListIdSchema
    .optional()
    .describe("Optional destination task list ID. If set, the task is moved from `tasklist` to this list while preserving its task ID. Omit to reposition within the current list. Note: recurring tasks cannot be moved between lists (Google Tasks API limitation)."),
});
server.registerTool(
  "move-task",
  {
    title: "Move Task",
    description: "Move a task to another position within the same list, or to a different list via destinationTasklist (task ID is preserved in both cases)",
    inputSchema: moveTaskSchema,
  },
  async (args: z.infer<typeof moveTaskSchema>) => {
    if (!isAuthenticated()) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Not authenticated. Please use the 'authenticate' tool first.",
          },
        ],
      };
    }

    try {
      await ensureValidToken();
      const moveParams: {
        tasklist: string;
        task: string;
        parent?: string;
        previous?: string;
        destinationTasklist?: string;
      } = {
        tasklist: args.tasklist,
        task: args.task,
      };

      if (args.parent !== undefined) moveParams.parent = args.parent;
      if (args.previous !== undefined) moveParams.previous = args.previous;
      if (args.destinationTasklist !== undefined) moveParams.destinationTasklist = args.destinationTasklist;

      const response = await tasks.tasks.move(moveParams);

      return {
        content: [
          {
            type: "text",
            text: `Task moved successfully:\n\n${JSON.stringify(
              response.data,
              null,
              2
            )}`,
          },
        ],
      };
    } catch (error) {
      console.error("Error moving task:", error);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error moving task: ${error}`,
          },
        ],
      };
    }
  }
);

// 8. Clear completed tasks
const clearCompletedTasksSchema = z.object({
  tasklist: TaskListIdSchema.describe("Task list ID"),
});
server.registerTool(
  "clear-completed-tasks",
  {
    title: "Clear Completed Tasks",
    description: "Clear all completed tasks from a task list",
    inputSchema: clearCompletedTasksSchema,
  },
  async (args: z.infer<typeof clearCompletedTasksSchema>) => {
    if (!isAuthenticated()) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "Not authenticated. Please use the 'authenticate' tool first.",
          },
        ],
      };
    }

    try {
      await ensureValidToken();
      await tasks.tasks.clear({
        tasklist: args.tasklist,
      });

      return {
        content: [
          {
            type: "text",
            text: `All completed tasks in list '${args.tasklist}' have been cleared.`,
          },
        ],
      };
    } catch (error) {
      console.error("Error clearing completed tasks:", error);
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Error clearing completed tasks: ${error}`,
          },
        ],
      };
    }
  }
);

// Graceful shutdown handler
async function gracefulShutdown(signal: string) {
  console.error(`${signal} received; shutting down gracefully`);
  if (authServer) {
    try {
      authServer.close();
      authServer = null;
    } catch (error) {
      console.error('Error closing auth server during shutdown:', error);
    }
  }
  try {
    await server.close();
  } catch (error) {
    console.error('Error closing server during shutdown:', error);
  }
  process.exit(0);
}

// Register shutdown handlers
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

// Start the server
async function main() {
  // Load saved credentials on startup
  await initializeCredentials();
  
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Google Tasks MCP Server running on stdio");
}

main().catch((error) => {
  console.error("Fatal error in main():", error);
  process.exit(1);
});
