const TELEGRAM_API = "https://api.telegram.org/bot";
const URL_FETCH_MAX_BYTES = 19 * 1024 * 1024;
const APK_MIME = "application/vnd.android.package-archive";
const KEY_DEFAULT_CHAT = "default_chat_id";
const KEY_WORKFLOW_APKS = "latest_workflow_apks";
const KEY_ACTION_COOLDOWN = "last_action_dispatch_ms";
const ACTION_COOLDOWN_MS = 45_000;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return json({ ok: true, service: "itube-apk-bot", repo: env.GITHUB_REPO });
    }

    if (url.pathname === "/default-chat" && request.method === "GET") {
      if (!isNotifyAuthorized(request, env)) {
        return new Response("Unauthorized", { status: 401 });
      }
      const chatId = await env.BOT_STATE.get(KEY_DEFAULT_CHAT);
      return json({ chat_id: chatId || "" });
    }

    if (url.pathname === "/workflow-complete" && request.method === "POST") {
      if (!isNotifyAuthorized(request, env)) {
        return new Response("Unauthorized", { status: 401 });
      }
      const payload = await request.json().catch(() => null);
      if (!payload || !Array.isArray(payload.apks) || payload.apks.length === 0) {
        return new Response("Bad Request", { status: 400 });
      }
      await env.BOT_STATE.put(KEY_WORKFLOW_APKS, JSON.stringify(payload));
      return json({ ok: true, saved: payload.apks.length });
    }

    if (request.method === "POST" && url.pathname === "/webhook") {
      if (env.WEBHOOK_SECRET) {
        const provided = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
        if (provided !== env.WEBHOOK_SECRET) {
          return new Response("Unauthorized", { status: 401 });
        }
      }

      const update = await request.json().catch(() => null);
      if (!update) return new Response("Bad Request", { status: 400 });

      ctx.waitUntil(handleUpdate(update, env));
      return new Response("OK", { status: 200 });
    }

    return new Response("Not Found", { status: 404 });
  },
};

function isNotifyAuthorized(request, env) {
  if (!env.BOT_NOTIFY_SECRET) return false;
  return request.headers.get("X-Bot-Notify-Secret") === env.BOT_NOTIFY_SECRET;
}

async function handleUpdate(update, env) {
  try {
    if (update.callback_query) {
      await handleCallback(update.callback_query, env);
      return;
    }

    const msg = update.message;
    if (!msg?.chat?.id) return;

    const chatId = msg.chat.id;
    await env.BOT_STATE.put(KEY_DEFAULT_CHAT, String(chatId));

    const text = (msg.text || "").trim();
    const cmd = text.split(/\s+/)[0]?.split("@")[0]?.toLowerCase();

    if (cmd === "/action" || cmd === "/build") {
      await triggerReleaseWorkflow(chatId, env);
    } else if (cmd === "/apk" || cmd === "/all" || cmd === "/latest") {
      await sendAllApks(chatId, env);
    } else if (cmd === "/start" || cmd === "/help") {
      await sendMenu(chatId, env);
    } else if (text.startsWith("/")) {
      await sendMenu(chatId, env);
    }
  } catch (err) {
    console.error("handleUpdate error:", err);
  }
}

async function handleCallback(query, env) {
  const chatId = query.message?.chat?.id;
  const data = query.data || "";

  await tg(env, "answerCallbackQuery", { callback_query_id: query.id }).catch(() => {});
  if (!chatId) return;

  await env.BOT_STATE.put(KEY_DEFAULT_CHAT, String(chatId));

  if (data === "all") {
    await sendAllApks(chatId, env);
  } else if (data === "action") {
    await triggerReleaseWorkflow(chatId, env);
  } else if (data.startsWith("one:")) {
    const index = Number(data.slice(4));
    await sendSingleApk(chatId, index, env);
  }
}

async function triggerReleaseWorkflow(chatId, env) {
  if (!env.GITHUB_TOKEN) {
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: "GitHub token is not configured on the bot worker.",
    });
    return;
  }

  const now = Date.now();
  const lastRaw = await env.BOT_STATE.get(KEY_ACTION_COOLDOWN);
  const lastMs = Number(lastRaw || 0);
  if (lastMs > 0 && now - lastMs < ACTION_COOLDOWN_MS) {
    const waitSec = Math.ceil((ACTION_COOLDOWN_MS - (now - lastMs)) / 1000);
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: `Release workflow was just triggered. Please wait ${waitSec}s before triggering another run.`,
    });
    return;
  }

  const workflow = env.RELEASE_WORKFLOW || "release.yml";
  const dispatchUrl = `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${workflow}/dispatches`;
  const res = await fetch(dispatchUrl, {
    method: "POST",
    headers: {
      "User-Agent": "iTube-Telegram-Bot/1.0",
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ref: "main",
      inputs: {
        notify_chat_id: String(chatId),
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: `Failed to trigger Release workflow (GitHub ${res.status}): ${errText.slice(0, 200)}`,
    });
    return;
  }

  await env.BOT_STATE.put(KEY_ACTION_COOLDOWN, String(now));

  const actionsUrl = `https://github.com/${env.GITHUB_REPO}/actions/workflows/${workflow}`;
  await tg(env, "sendMessage", {
    chat_id: chatId,
    text:
      `🚀 <b>Release workflow started!</b>\n` +
      `Building signed release APKs on <code>main</code>.\n` +
      `All raw <code>.apk</code> files will be sent here automatically once the build finishes (~5–6 min).\n\n` +
      `🔗 <a href="${actionsUrl}">View workflow runs</a>`,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  });
}

async function getLatestApkSource(env) {
  const [wfRaw, release] = await Promise.all([
    env.BOT_STATE.get(KEY_WORKFLOW_APKS),
    fetchLatestRelease(env).catch(() => null),
  ]);

  let wf = null;
  if (wfRaw) {
    try {
      wf = JSON.parse(wfRaw);
    } catch {}
  }

  if (wf && Array.isArray(wf.apks) && wf.apks.length > 0) {
    const wfTime = Date.parse(wf.created_at || "") || 0;
    const relTime = Date.parse(release?.publishedAt || "") || 0;
    if (!release || wfTime >= relTime) {
      return {
        label: `build #${wf.run_number || "latest"}${wf.sha ? ` (${wf.sha})` : ""}`,
        apks: wf.apks,
      };
    }
  }

  if (release && release.apks.length > 0) {
    return {
      label: release.tag,
      apks: release.apks,
    };
  }

  return null;
}

async function fetchLatestRelease(env) {
  const headers = {
    "User-Agent": "iTube-Telegram-Bot/1.0",
    Accept: "application/vnd.github+json",
  };
  const base = `https://api.github.com/repos/${env.GITHUB_REPO}`;

  let res = await fetch(`${base}/releases/latest`, { headers });
  if (!res.ok) {
    res = await fetch(`${base}/releases?per_page=1`, { headers });
    if (!res.ok) throw new Error(`GitHub API returned ${res.status}`);
    const list = await res.json();
    if (!Array.isArray(list) || list.length === 0) throw new Error("No releases found");
    return extractRelease(list[0]);
  }
  return extractRelease(await res.json());
}

function extractRelease(rel) {
  const apks = (rel.assets || []).filter((a) => a.name && a.name.toLowerCase().endsWith(".apk"));
  return {
    tag: rel.tag_name || "latest",
    name: rel.name || rel.tag_name || "iTube",
    publishedAt: rel.published_at || rel.created_at || "",
    htmlUrl: rel.html_url,
    apks,
  };
}

async function sendMenu(chatId, env) {
  const source = await getLatestApkSource(env);
  if (!source || source.apks.length === 0) {
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: "No APK files found yet. Send /action to build the latest Release APKs.",
    });
    return;
  }

  const keyboard = [
    [{ text: `📦 Send All ${source.apks.length} APKs (Raw)`, callback_data: "all" }],
    [{ text: "🚀 Run Release Action", callback_data: "action" }],
  ];

  for (let i = 0; i < source.apks.length; i += 2) {
    const row = [apkButton(source.apks[i], i)];
    if (source.apks[i + 1]) row.push(apkButton(source.apks[i + 1], i + 1));
    keyboard.push(row);
  }

  await tg(env, "sendMessage", {
    chat_id: chatId,
    text:
      `<b>iTube (${escapeHtml(source.label)})</b>\n` +
      `Tap below to receive raw <code>.apk</code> files directly (no zip).\n\n` +
      `• /apk — Send all ${source.apks.length} latest raw APKs\n` +
      `• /action — Run Release workflow & auto-send new APKs`,
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: keyboard },
  });
}

function apkButton(asset, index) {
  const short = asset.name
    .replace(/^iTube[-_]/i, "")
    .replace(/-release\.apk$/i, "")
    .replace(/\.apk$/i, "");
  return {
    text: `${short} (${formatSize(asset.size)})`,
    callback_data: `one:${index}`,
  };
}

async function sendAllApks(chatId, env) {
  const source = await getLatestApkSource(env);
  if (!source || source.apks.length === 0) {
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: "No APK files found yet. Send /action to build the latest Release APKs.",
    });
    return;
  }

  await tg(env, "sendMessage", {
    chat_id: chatId,
    text: `Sending all ${source.apks.length} raw APKs from <b>iTube ${escapeHtml(source.label)}</b>…`,
    parse_mode: "HTML",
  });

  const failed = [];
  for (const asset of source.apks) {
    try {
      await sendApkAsset(chatId, asset, source.label, env);
    } catch (err) {
      console.error(`Failed sending ${asset.name}:`, err);
      failed.push(asset);
    }
  }

  if (failed.length > 0) {
    const links = failed
      .map((a) =>
        a.browser_download_url
          ? `• <a href="${escapeHtml(a.browser_download_url)}">${escapeHtml(a.name)}</a> (${formatSize(a.size)})`
          : `• ${escapeHtml(a.name)} (${formatSize(a.size)})`
      )
      .join("\n");
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: `Could not upload ${failed.length} APK(s) directly:\n${links}`,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
  }
}

async function sendSingleApk(chatId, index, env) {
  const source = await getLatestApkSource(env);
  const asset = source?.apks?.[index];
  if (!asset) {
    await tg(env, "sendMessage", { chat_id: chatId, text: "APK not found in latest build." });
    return;
  }

  await tg(env, "sendChatAction", { chat_id: chatId, action: "upload_document" }).catch(() => {});
  try {
    await sendApkAsset(chatId, asset, source.label, env);
  } catch (err) {
    console.error(`Failed sending ${asset.name}:`, err);
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: asset.browser_download_url
        ? `Direct upload failed for ${asset.name}. Download link:\n${asset.browser_download_url}`
        : `Direct upload failed for ${asset.name}.`,
    });
  }
}

async function sendApkAsset(chatId, asset, label, env) {
  const caption = `iTube ${label} • ${asset.name} (${formatSize(asset.size)})`;

  await tg(env, "sendChatAction", { chat_id: chatId, action: "upload_document" }).catch(() => {});

  // Instant Telegram file_id delivery when cached from the latest workflow run.
  if (asset.file_id) {
    await tg(env, "sendDocument", {
      chat_id: chatId,
      document: asset.file_id,
      caption,
    });
    return;
  }

  // Fallback for GitHub Release assets: try URL fetch <= 19 MB, else zero-copy stream upload.
  if (asset.size > 0 && asset.size <= URL_FETCH_MAX_BYTES) {
    try {
      const redirectRes = await fetch(asset.browser_download_url, { redirect: "manual" });
      const resolvedUrl = redirectRes.headers.get("location") || asset.browser_download_url;
      await tg(env, "sendDocument", {
        chat_id: chatId,
        document: resolvedUrl,
        caption,
        disable_content_type_detection: false,
      });
      return;
    } catch (err) {
      console.warn(`URL sendDocument failed for ${asset.name}, falling back to stream upload:`, err.message);
    }
  }

  await streamDocumentUpload(chatId, asset, caption, env);
}

async function streamDocumentUpload(chatId, asset, caption, env) {
  const upstream = await fetch(asset.browser_download_url, {
    redirect: "follow",
    headers: { "User-Agent": "iTube-Telegram-Bot/1.0" },
  });
  if (!upstream.ok || !upstream.body) {
    throw new Error(`Upstream download failed: ${upstream.status}`);
  }

  const contentLength = Number(upstream.headers.get("content-length") || asset.size || 0);
  const boundary = `----iTubeBot${crypto.randomUUID().replace(/-/g, "")}`;
  const enc = new TextEncoder();

  const safeName = asset.name.replace(/["\r\n]/g, "_");
  const partHead = enc.encode(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="chat_id"\r\n\r\n` +
      `${chatId}\r\n` +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="caption"\r\n\r\n` +
      `${caption}\r\n` +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="document"; filename="${safeName}"\r\n` +
      `Content-Type: ${APK_MIME}\r\n\r\n`
  );
  const partTail = enc.encode(`\r\n--${boundary}--\r\n`);
  const totalBytes = contentLength > 0 ? partHead.byteLength + contentLength + partTail.byteLength : 0;

  const { readable, writable } = totalBytes > 0 && typeof FixedLengthStream === "function"
    ? new FixedLengthStream(totalBytes)
    : new TransformStream();

  const pump = (async () => {
    try {
      const headWriter = writable.getWriter();
      await headWriter.write(partHead);
      headWriter.releaseLock();

      await upstream.body.pipeTo(writable, { preventClose: true });

      const tailWriter = writable.getWriter();
      await tailWriter.write(partTail);
      await tailWriter.close();
    } catch (err) {
      await writable.abort(err).catch(() => {});
    }
  })();

  const headers = {
    "Content-Type": `multipart/form-data; boundary=${boundary}`,
  };
  if (totalBytes > 0) {
    headers["Content-Length"] = String(totalBytes);
  }

  const res = await fetch(`${TELEGRAM_API}${env.BOT_TOKEN}/sendDocument`, {
    method: "POST",
    headers,
    body: readable,
  });
  await pump;

  const data = await res.json();
  if (!data.ok) {
    throw new Error(`Telegram sendDocument error ${data.error_code}: ${data.description}`);
  }
  return data.result;
}

async function tg(env, method, payload) {
  const res = await fetch(`${TELEGRAM_API}${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!data.ok) {
    throw new Error(`Telegram ${method} error ${data.error_code}: ${data.description}`);
  }
  return data.result;
}

function formatSize(bytes) {
  if (!bytes || bytes <= 0) return "unknown size";
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(1)} MB`;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
