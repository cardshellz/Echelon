import { once } from "node:events";
import { createServer } from "node:net";

// Test-only SMTP dialogue. No relay or forwarding code. One synthetic envelope
// per connection, and DATA is never permitted after an unexpected recipient.
const sender = "sender@stage0.invalid";
const recipient = "vendor@stage0.invalid";
const password = "stage0-fixture";
const auth = Buffer.from("\0" + sender + "\0" + password).toString("base64");
const maxBytes = 64 * 1024;

export async function withMailSink(run, route = "mail") {
  if (!globalThis.stage0Guard) throw new Error("STAGE0_GUARD_REQUIRED");
  const sockets = new Set();
  const receipts = [];
  const failures = [];
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", error => failures.push(error.code ?? "SMTP_SOCKET_ERROR"));
    socket.setTimeout(5000, () => socket.destroy(new Error("SMTP_TIMEOUT")));
    socket.setEncoding("utf8");
    let buffer = "";
    let size = 0;
    let state = "hello";
    const lines = [];
    socket.write("220 stage0.invalid ESMTP\r\n");
    socket.on("data", chunk => {
      size += Buffer.byteLength(chunk);
      if (size > maxBytes) return socket.destroy(new Error("SMTP_TOO_LARGE"));
      buffer += chunk;
      while (buffer.includes("\r\n")) {
        const end = buffer.indexOf("\r\n");
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (state === "hello" && /^EHLO \S+$/.test(line)) {
          state = "auth";
          socket.write("250-stage0.invalid\r\n250 AUTH PLAIN\r\n");
        } else if (state === "auth" && line === "AUTH PLAIN " + auth) {
          state = "from";
          socket.write("235 Authenticated\r\n");
        } else if (state === "from" && line === "MAIL FROM:<" + sender + ">") {
          state = "recipient";
          socket.write("250 Sender OK\r\n");
        } else if (state === "recipient" && line === "RCPT TO:<" + recipient + ">") {
          state = "data";
          socket.write("250 Recipient OK\r\n");
        } else if (state === "recipient" && line.startsWith("RCPT TO:")) {
          globalThis.stage0Guard.receipt(route, "SMTP", "wrong_target");
          receipts.push({ status: "recipient_refused" });
          return socket.end("550 Recipient refused\r\n");
        } else if (state === "data" && line === "DATA") {
          state = "body";
          socket.write("354 Send fixture\r\n");
        } else if (state === "body") {
          if (line !== ".") lines.push(line);
          else {
            state = "done";
            globalThis.stage0Guard.receipt(route, "SMTP", "captured");
            receipts.push({ status: "accepted", data: lines.join("\r\n") });
            socket.write("250 Captured locally\r\n");
          }
        } else if (line === "QUIT") {
          return socket.end("221 Bye\r\n");
        } else {
          failures.push("SMTP_UNEXPECTED_" + state);
          return socket.end("503 Unexpected command\r\n");
        }
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await run({
      receipts, recipient,
      env: {
        SMTP_HOST: "127.0.0.1", SMTP_PORT: String(server.address().port),
        SMTP_USER: sender, SMTP_PASS: password, SMTP_FROM: sender,
      },
    });
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
  if (failures.length) throw new Error(failures.join(","));
}
