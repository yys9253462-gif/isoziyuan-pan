// 爱搜云盘 · 谷歌云盘全自动定时保活边缘函数
// 仅在云端定时触发时携独立保活密钥调用主站保活接口，持续重置谷歌刷新令牌 6 个月闲置计时器

export async function runKeepalive(env, trigger = "cron") {
  const target = String(env?.PAN_ORIGIN || "https://pan.ailxw.com").replace(/\/+$/, "");
  const secret = typeof env?.KEEPALIVE_SECRET === "string" ? env.KEEPALIVE_SECRET.trim() : "";
  if (!secret || secret.length < 16) {
    throw new Error("缺少有效的保活密钥环境变量");
  }
  const url = `${target}/api/gdrive/keepalive`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secret}`,
      Origin: target,
      "Content-Type": "application/json",
      "User-Agent": "Mozilla/5.0 (compatible; IsoziyuanPanKeepalive/1.0)",
    },
    body: JSON.stringify({ trigger }),
  });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text.slice(0, 300) };
  }
  if (!response.ok) {
    throw new Error(`主站保活接口返回异常状态码 ${response.status}`);
  }
  return data;
}

export default {
  async scheduled(controller, env, ctx) {
    const task = runKeepalive(env, `cron:${controller?.cron || "scheduled"}`)
      .then((res) => {
        console.log(
          JSON.stringify({
            scope: "pan-gdrive-keepalive",
            ok: Boolean(res?.allOk),
            total: Number(res?.total || 0),
            okCount: Number(res?.okCount || 0),
            failCount: Number(res?.failCount || 0),
          })
        );
      })
      .catch((error) => {
        console.error(JSON.stringify({ scope: "pan-gdrive-keepalive", error: String(error?.message || error) }));
        throw error;
      });
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  },

  async fetch() {
    // 禁用公开 HTTP 访问，仅允许内部定时触发，缩小暴露面
    return new Response("Not Found", {
      status: 404,
      headers: { "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" },
    });
  },
};
