import { createPublicEoiTesterWorker } from "./lib/preReleaseTesterHandoff.js";

const handle = createPublicEoiTesterWorker();

export default {
  fetch(request, env) {
    return handle(request, env);
  },
};
