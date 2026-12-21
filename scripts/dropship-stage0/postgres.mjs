import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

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
export async function withCluster(directory, env, run) {
  if (!bin) throw new Error("PostgreSQL 17 installation path unknown on this platform");
  const data = join(directory, "data");
  const passwordFile = join(directory, "password");
  const log = join(directory, "postgres.log");
  const port = await selectPort();
  const owner = "stage0_owner";
  const bootstrapPassword = randomBytes(32).toString("hex");
  const password = randomBytes(32).toString("hex");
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
    // Some migrations require fixed schema names. Give each non-transactional suite
    // its own empty database without granting test processes CREATEDB or superuser.
    // Feed generated hexadecimal credentials through stdin only, never argv.
    const psql = join(bin, process.platform === "win32" ? "psql.exe" : "psql");
    execFileSync(psql, ["-X", "-w", "-v", "ON_ERROR_STOP=1", "-h", host, "-p", String(port), "-U", owner, "-d", "postgres"], {
      cwd: directory, env: { ...env, PGPASSWORD: bootstrapPassword }, windowsHide: true,
      input: [
        "CREATE ROLE stage0 LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '" + password + "';",
        "CREATE DATABASE stage0 OWNER stage0;",
        "CREATE DATABASE stage0_fixtures OWNER stage0;",
        "CREATE DATABASE stage0_ebay_sync OWNER stage0;",
        "CREATE DATABASE stage0_fulfillment OWNER stage0;",
        "CREATE DATABASE stage0_identity OWNER stage0;",
        "CREATE DATABASE stage0_funding OWNER stage0;",
      ].join("\n"),
    });
    const url = "postgresql://stage0:" + password + "@" + host + ":" + port + "/stage0";
    await run({ ECHELON_TEST_DATABASE_URL: url, ECHELON_TEST_DATABASE_DISPOSABLE: "true" });
  } finally {
    if (existsSync(pidFile)) execute("pg_ctl", ["-m", "fast", "-w", "stop"]);
  }
}
