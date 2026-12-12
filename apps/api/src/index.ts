import { createApp } from "./app.js";
import { config } from "./config.js";
import { aiConfigLogLine } from "./ai/client.js";

createApp().listen(config.port, () => {
  console.log(`API listening on :${config.port}`);
  console.log(aiConfigLogLine());
});
