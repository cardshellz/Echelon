import { assertDropshipSandboxHost } from "./domain/dropship-sandbox-host";
export { installDropshipSandboxIngress } from "./interfaces/http/dropship-sandbox-ingress";

// Import first in both entry points. Application modules can construct pools
// during evaluation, before the HTTP listener or worker startup checks.
assertDropshipSandboxHost(process.env);
