import { validHealth } from "../rehearsal.mjs";
import { probe } from "./probe.mjs";

export default function watchPortal() {
  probe({}, body => validHealth(200, body));
}
