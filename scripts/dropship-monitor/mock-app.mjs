import { createServer } from "node:http";

// The monitor and its receiver must outlive this disposable process.
if (!process.send) throw new Error("Run the rehearsal through node --test");
const app = createServer((request, response) => {
  if (request.method !== "GET" || request.url !== "/api/health") {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify({ ok: true }));
});
process.once("disconnect", () => {
  app.close();
  app.closeAllConnections();
});
app.listen(0, "127.0.0.1", () => process.send({ port: app.address().port }));
