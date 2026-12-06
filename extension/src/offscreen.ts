// Chrome-only offscreen document: clipboard writes and blob URLs for downloads.
import { Api } from "./api.ts";
import { keyFromB64 } from "./crypto.ts";
import { downloadFile } from "./files.ts";
import type { Msg } from "./push.ts";

chrome.runtime.onMessage.addListener((raw, _sender, respond) => {
  const msg = raw as Msg;
  if (msg?.to !== "offscreen") return;
  const run = async () => {
    switch (msg.type) {
      case "copy": {
        const ta = document.getElementById("clip") as HTMLTextAreaElement;
        ta.value = msg.text;
        ta.select();
        if (!document.execCommand("copy")) throw new Error("copy failed");
        ta.value = "";
        return {};
      }
      case "decrypt": {
        const blob = await downloadFile(new Api(msg.relay, msg.token), await keyFromB64(msg.key), msg.fileId, msg.meta);
        return { url: URL.createObjectURL(blob) };
      }
      case "revoke": URL.revokeObjectURL(msg.url); return {};
    }
  };
  run().then((r) => respond({ ok: true, ...r }), (e) => respond({ ok: false, error: String(e?.message ?? e) }));
  return true;
});
