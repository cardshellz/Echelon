import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const bin = {
  win32: "C:/Program Files/PostgreSQL/17/bin",
  linux: "/usr/lib/postgresql/17/bin",
  darwin: "/opt/homebrew/opt/postgresql@17/bin",
}[process.platform];
const host = "127.0.0.1";

async function selectPort() {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      const { port } = server.address();
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

// Never accept a connection string, service file, existing data directory, or caller-selected port.
// pg_ctl must successfully bind the chosen port before any test process receives the generated URL.
async function withPostgres(directory, env, run) {
  if (!bin) throw new Error("PostgreSQL 17 installation path unknown on this platform");
  const data = join(directory, "data");
  const passwordFile = join(directory, "password");
  const log = join(directory, "postgres.log");
  const port = await selectPort();
  const owner = "stage0_owner";
  const bootstrapPassword = randomBytes(32).toString("hex");
  const execute = (tool, args) => {
    const executable = join(bin, process.platform === "win32" ? tool + ".exe" : tool);
    execFileSync(executable, ["-D", data, ...args], {
      cwd: directory, env, stdio: ["ignore", "ignore", "inherit"], windowsHide: true,
    });
  };
  writeFileSync(passwordFile, bootstrapPassword + "\n", { mode: 0o600, flag: "wx" });
  try {
    execute("initdb", ["-U", owner, "--auth=scram-sha-256", "--pwfile", passwordFile, "--locale=C", "-E", "UTF8"]);
  } finally {
    unlinkSync(passwordFile);
  }
  appendFileSync(join(data, "postgresql.conf"), [
    "", "listen_addresses='127.0.0.1'", "unix_socket_directories=''", "port=" + port, "",
  ].join("\n"));
  const pidFile = join(data, "postmaster.pid");
  try {
    execute("pg_ctl", ["-l", log, "-w", "start"]);
    const fields = readFileSync(pidFile, "utf8").split(/\r?\n/);
    if (fields[3] !== String(port) || fields[5] !== host || fields[7]?.trim() !== "ready") {
      throw new Error("Unverified PostgreSQL listener");
    }
    // Feed generated hexadecimal credentials through stdin only, never argv.
    const psql = join(bin, process.platform === "win32" ? "psql.exe" : "psql");
    function initialize(input) {
      try {
        execFileSync(psql, ["-X", "-w", "-v", "ON_ERROR_STOP=1", "-h", host, "-p", String(port), "-U", owner, "-d", "postgres"], {
          cwd: directory, env: { ...env, PGPASSWORD: bootstrapPassword }, windowsHide: true,
          input, stdio: ["pipe", "ignore", "ignore"],
        });
      } catch {
        // psql diagnostics can echo CREATE ROLE statements containing passwords.
        throw new Error("Stage 0 PostgreSQL initialization failed");
      }
    }
    await run({ port, initialize });
  } finally {
    if (existsSync(pidFile)) execute("pg_ctl", ["-m", "fast", "-w", "stop"]);
  }
}

export async function withCluster(directory, env, run) {
  await withPostgres(directory, env, async ({ port, initialize }) => {
    // Some migrations require fixed schema names. Give each non-transactional suite
    // its own empty database without granting test processes CREATEDB or superuser.
    const password = randomBytes(32).toString("hex");
    initialize([
      "CREATE ROLE stage0 LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '" + password + "';",
      "CREATE DATABASE stage0 OWNER stage0;",
      "CREATE DATABASE stage0_fixtures OWNER stage0;",
      "CREATE DATABASE stage0_ebay_sync OWNER stage0;",
      "CREATE DATABASE stage0_fulfillment OWNER stage0;",
      "CREATE DATABASE stage0_identity OWNER stage0;",
      "CREATE DATABASE stage0_funding OWNER stage0;",
    ].join("\n"));
    const url = "postgresql://stage0:" + password + "@" + host + ":" + port + "/stage0";
    await run({ ECHELON_TEST_DATABASE_URL: url, ECHELON_TEST_DATABASE_DISPOSABLE: "true" });
  });
}

// On Windows an antivirus or file indexer may still hold a handle just
// after pg_ctl returns. Bound retries and propagate any persistent error.
export function removeStoppedCluster(directory) {
  if (dirname(resolve(directory)) !== resolve(tmpdir())
      || !/^(?:dropship-stage0|stage0-hosts)-[A-Za-z0-9]{6}$/.test(basename(directory))
      || !lstatSync(directory).isDirectory()) throw new Error("Unverified Stage 0 temporary directory");
  if (existsSync(join(directory, "data/postmaster.pid"))) {
    throw new Error("PostgreSQL may still be running, inspect " + directory);
  }
  rmSync(directory, { recursive: true, maxRetries: 10, retryDelay: 200 });
}

async function withDisposableHost(run) {
  const directory = mkdtempSync(join(tmpdir(), "stage0-hosts-"));
  const env = { TEMP: directory, TMP: directory, TMPDIR: directory, TZ: "UTC" };
  if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
  try {
    await withPostgres(directory, env, options => run({ ...options, env }));
  } finally {
    removeStoppedCluster(directory);
  }
}

// Start from a genuinely empty database. The application cannot install the
// privileged extension or access the bootstrap password. No role or fixture
// from the access-control test is reused during baseline initialization.
export async function withEmptyEchelonHost(run) {
  await withDisposableHost(async ({ port, initialize, env }) => {
    const password = randomBytes(32).toString("hex");
    initialize([
      "CREATE ROLE echelon LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '" + password + "';",
      "CREATE DATABASE echelon OWNER echelon;",
      "REVOKE ALL ON DATABASE postgres, template1, echelon FROM PUBLIC;",
      "\\connect echelon",
      // The unmodified baseline issues COMMENT ON EXTENSION, which requires
      // ownership. Limit reassignment to this one object in this fresh cluster.
      "CREATE ROLE extension_installer NOLOGIN SUPERUSER;",
      "SET ROLE extension_installer;",
      "CREATE EXTENSION pg_stat_statements WITH SCHEMA public;",
      "RESET ROLE;",
      "REASSIGN OWNED BY extension_installer TO echelon;",
      "DROP ROLE extension_installer;",
    ].join("\n"));
    await run({
      ...env, SERVER_HOST: host, DISABLE_SCHEDULERS: "true", MIGRATION_DATABASE_SSL: "disable",
      DROPSHIP_REQUIRE_SANDBOX: "true", DROPSHIP_SANDBOX_ORIGIN: "https://echelon.fixture.test",
      DATABASE_URL: "postgresql://echelon:" + password + "@" + host + ":" + port + "/echelon",
    });
  });
}

// A separate cluster keeps PUBLIC privileges on the existing Vitest databases out
// of this rehearsal. Only the bootstrap owner can grant access or change the view.
export async function withHostDatabases(run) {
  await withDisposableHost(async ({ port, initialize }) => {
    const databases = ["echelon", "club", "archon"];
    const roles = [...databases, "monitor"];
    const passwords = new Map(roles.map(role => [role, randomBytes(32).toString("hex")]));
    // Identifiers are fixed here. Passwords contain hex digits only.
    initialize([
      "REVOKE ALL ON DATABASE postgres, template1 FROM PUBLIC;",
      ...roles.map(role =>
        `CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${passwords.get(role)}';`),
      "ALTER ROLE monitor SET default_transaction_read_only = on;",
      ...databases.flatMap(database => [
        `CREATE DATABASE ${database};`,
        `REVOKE ALL ON DATABASE ${database} FROM PUBLIC;`,
        `GRANT CONNECT ON DATABASE ${database} TO ${database};`,
        `\\connect ${database}`,
        "CREATE TABLE public.fixture (marker text PRIMARY KEY, healthy boolean NOT NULL);",
        `GRANT SELECT, INSERT, UPDATE ON public.fixture TO ${database};`,
      ]),
      "\\connect echelon",
      "CREATE VIEW public.probe AS SELECT healthy FROM public.fixture;",
      "GRANT CONNECT ON DATABASE echelon TO monitor;",
      "GRANT SELECT ON public.probe TO monitor;",
    ].join("\n"));

    await run((user, database) => {
      if (!passwords.has(user) || ![...databases, "postgres", "template1"].includes(database)) {
        throw new Error("Unknown Stage 0 PostgreSQL role or database");
      }
      return {
        host, port, user, database, password: passwords.get(user), ssl: false,
        application_name: "stage0-hosts", options: "-c search_path=pg_catalog,public",
        connectionTimeoutMillis: 5000,
      };
    });
  });
}
