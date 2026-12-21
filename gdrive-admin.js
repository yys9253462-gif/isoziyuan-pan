// 谷歌云盘管理与一键网页授权模块（仅申请自建文件权限，密钥全程加密入库永不回传）
(() => {
  const {
    state,
    esc,
    api,
    toast,
    setStatus,
    setStorage,
    copyText,
    confirmAction,
    bindBackdropClose,
    updateSpaceCount,
    render,
  } = window.PanAdmin;

  const dialog = document.querySelector("#gdriveDialog");
  const connectionsEl = document.querySelector("#gdriveConnections");
  const appBadgeEl = document.querySelector("#gdriveAppBadge");
  const keepaliveBtn = document.querySelector("#runGdriveKeepalive");
  const keepaliveBarEl = document.querySelector("#gdriveKeepaliveBar");
  const appDetailsEl = document.querySelector("#gdriveAppDetails");
  const callbackUrlEl = document.querySelector("#gdriveCallbackUrl");
  const clientIdInput = document.querySelector("#gdriveClientId");
  const clientSecretInput = document.querySelector("#gdriveClientSecret");
  const appSourceHintEl = document.querySelector("#gdriveAppSourceHint");
  const spaceNameInput = document.querySelector("#gdriveSpaceName");
  const rootFolderInput = document.querySelector("#gdriveRootFolder");
  const startAuthBtn = document.querySelector("#startGdriveAuth");
  const saveAppBtn = document.querySelector("#saveGdriveApp");
  const statusEl = document.querySelector("#gdriveStatus");

  let callbackUrl = `${location.origin}/api/gdrive/callback`;
  let renamingId = "";
  let keepaliveSummary = null;

  const pad2 = (n) => String(n).padStart(2, "0");

  function formatStamp(sec) {
    const ts = Number(sec || 0);
    if (!Number.isFinite(ts) || ts <= 0) return "";
    const d = new Date(ts * 1000);
    if (Number.isNaN(d.getTime())) return "";
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function renderKeepaliveBar() {
    const list = state.gdriveAccounts || [];
    if (keepaliveBtn) keepaliveBtn.hidden = list.length === 0;
    if (!keepaliveBarEl) return;
    if (!list.length) {
      keepaliveBarEl.hidden = true;
      return;
    }
    keepaliveBarEl.hidden = false;
    if (!keepaliveSummary || !keepaliveSummary.at) {
      keepaliveBarEl.className = "gdrive-keepalive-bar";
      keepaliveBarEl.innerHTML =
        "<span>自动保活已就绪：云端定时任务每 3 天自动刷新一次授权令牌，也可随时点右上角手动自检。</span>";
      return;
    }
    const modeLabel = keepaliveSummary.trigger === "cron" ? "云端定时保活" : "手动保活自检";
    const stamp = formatStamp(keepaliveSummary.at);
    const ok = Boolean(keepaliveSummary.allOk);
    keepaliveBarEl.className = "gdrive-keepalive-bar " + (ok ? "is-ok" : "is-error");
    keepaliveBarEl.innerHTML = ok
      ? `<span>上次${esc(modeLabel)}（${esc(stamp)}）：全部 ${Number(keepaliveSummary.okCount || 0)} 个账号令牌与目录健康</span><span>每 3 天自动续期</span>`
      : `<span>上次${esc(modeLabel)}（${esc(stamp)}）：${Number(keepaliveSummary.failCount || 0)} 个账号异常，请尽快点击「重新授权」</span>`;
  }

  function selectedGdrive() {
    return (state.gdriveAccounts || []).find((a) => "gdrive:" + a.id === state.storage);
  }

  function renderAppStatus() {
    const app = state.gdriveApp || { configured: false, source: "none", clientId: "" };
    if (callbackUrlEl) callbackUrlEl.textContent = callbackUrl;
    if (clientIdInput && !clientIdInput.value && app.clientId) {
      clientIdInput.value = app.clientId;
    }
    if (app.configured) {
      appBadgeEl.textContent = app.source === "env" ? "应用已就绪（环境变量）" : "应用已就绪";
      appBadgeEl.className = "gdrive-app-badge is-ready";
      appSourceHintEl.textContent =
        app.source === "env"
          ? "已从平台环境变量读取应用凭据；如需覆盖可在此填写并保存。"
          : "应用密钥已加密保存，留空即可沿用原值。";
    } else {
      appBadgeEl.textContent = "待填写应用凭据";
      appBadgeEl.className = "gdrive-app-badge is-missing";
      appSourceHintEl.textContent = "首次启用需先填写谷歌开放平台应用编号与密钥，所有谷歌账号共用这一组。";
    }
  }

  function renderGdriveSpaces() {
    const list = state.gdriveAccounts || [];
    document.querySelector("#gdriveSpaces").innerHTML = list
      .map(
        (a) =>
          `<button type="button" class="storage-tab" data-storage="gdrive:${esc(
            a.id
          )}"><span class="storage-dot gdrive" aria-hidden="true"></span><span class="storage-tab-body"><b>${esc(
            a.name
          )}</b><small>${esc(a.email || a.rootFolderName || "谷歌云盘")}</small></span><svg class="storage-tab-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"></polyline></svg></button>`
      )
      .join("");

    document.querySelectorAll(".storage-tab").forEach((tab) => {
      tab.classList.toggle("active", tab.dataset.storage === state.storage);
      tab.onclick = () => setStorage(tab.dataset.storage);
    });
    updateSpaceCount();
  }

  function renderGdriveConnections() {
    renderKeepaliveBar();
    const list = state.gdriveAccounts || [];
    if (!list.length) {
      connectionsEl.innerHTML =
        '<p class="muted">尚未绑定任何谷歌云盘账号。配置一次应用凭据后，点击下方按钮即可一键网页授权接入。</p>';
      return;
    }
    connectionsEl.innerHTML = list
      .map((a) => {
        const safeId = esc(a.id);
        const safeName = esc(a.name);
        if (renamingId === a.id) {
          return `<div class="r2-connection is-editing"><div class="gdrive-rename-row"><input class="gdrive-rename-input" data-gd-rename-input="${safeId}" maxlength="60" value="${safeName}" aria-label="输入新空间名称"><button type="button" class="table-button" data-gd-rename-save="${safeId}">保存</button><button type="button" class="table-button" data-gd-rename-cancel="1">取消</button></div></div>`;
        }
        const statusTag =
          a.keepaliveStatus === "ok"
            ? `<span class="gdrive-health-tag is-ok">保活正常${a.keepaliveAt ? ` · ${esc(formatStamp(a.keepaliveAt).slice(5))}` : ""}</span>`
            : a.keepaliveStatus === "error"
            ? '<span class="gdrive-health-tag is-error">需要重新授权</span>'
            : '<span class="gdrive-health-tag">待首次保活</span>';
        const errorLine = a.keepaliveStatus === "error" && a.keepaliveError ? `<span class="gdrive-conn-error">${esc(a.keepaliveError)}</span>` : "";
        return `<div class="r2-connection"><div><div class="gdrive-conn-head"><b>${safeName}</b>${statusTag}</div><small>${esc(
          a.email || "谷歌账号"
        )} · 隔离目录：${esc(a.rootFolderName || "爱搜云盘")}</small>${errorLine}</div><div class="gdrive-conn-actions"><button type="button" class="table-button" data-gd-rename="${safeId}">改名</button><button type="button" class="table-button" data-gd-reauth="${safeId}">重新授权</button><button type="button" class="table-button delete" data-gd-remove="${safeId}">移除</button></div></div>`;
      })
      .join("");
    if (renamingId) {
      const input = connectionsEl.querySelector("[data-gd-rename-input]");
      if (input) {
        input.focus();
        input.select();
      }
    }
  }

  async function loadGdriveAccounts() {
    try {
      const data = await api("/api/gdrive-accounts");
      state.gdriveApp = data.app || { configured: false, source: "none", clientId: "" };
      state.gdriveAccounts = data.accounts || [];
      keepaliveSummary = data.keepalive || null;
      if (data.callbackUrl) callbackUrl = data.callbackUrl;
      renderAppStatus();
      renderGdriveSpaces();
      renderGdriveConnections();
    } catch {
      state.gdriveAccounts = state.gdriveAccounts || [];
      renderGdriveSpaces();
    }
  }

  async function beginOAuth({ mode = "new", accountId = "", name = "", rootFolderName = "" }) {
    if (!state.gdriveApp?.configured) {
      appDetailsEl.open = true;
      setStatus(statusEl, "请先在下方填写并保存谷歌开放平台应用编号与密钥，然后再点击一键授权。", "warn");
      clientIdInput.focus();
      return;
    }
    startAuthBtn.disabled = true;
    setStatus(statusEl, "正在跳转谷歌官方授权页面…", "warn");
    try {
      const res = await api("/api/gdrive/auth-start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode, accountId, name, rootFolderName }),
      });
      if (!res.authUrl) throw new Error("未获取到谷歌授权地址");
      location.assign(res.authUrl);
    } catch (error) {
      startAuthBtn.disabled = false;
      setStatus(statusEl, error.message, "error");
    }
  }

  document.querySelector("#openGdriveSettings").addEventListener("click", async () => {
    setStatus(statusEl, "");
    spaceNameInput.value = "";
    rootFolderInput.value = "爱搜云盘";
    clientSecretInput.value = "";
    dialog.showModal();
    await loadGdriveAccounts();
    if (state.gdriveApp?.clientId) clientIdInput.value = state.gdriveApp.clientId;
    appDetailsEl.open = !state.gdriveApp?.configured;
  });

  document.querySelector("#gdriveClose").addEventListener("click", () => dialog.close());
  document.querySelector("#gdriveCloseTop").addEventListener("click", () => dialog.close());
  bindBackdropClose(dialog);

  document.querySelector("#copyGdriveCallback").addEventListener("click", () => {
    copyText(callbackUrl, "谷歌授权回调地址");
  });

  if (keepaliveBtn) {
    keepaliveBtn.addEventListener("click", async () => {
      keepaliveBtn.disabled = true;
      setStatus(statusEl, "正在强制刷新所有谷歌云盘授权令牌并探测隔离目录…", "warn");
      try {
        const res = await api("/api/gdrive/keepalive", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        await loadGdriveAccounts();
        if (res.allOk) {
          setStatus(statusEl, `保活自检通过：全部 ${res.okCount} 个谷歌云盘账号令牌已续期且隔离目录正常。`, "success");
          toast("谷歌云盘保活续期成功", "success");
        } else {
          setStatus(statusEl, `保活自检完成：${res.okCount} 个正常，${res.failCount} 个异常，请对异常账号点击「重新授权」。`, "error");
          toast("部分谷歌云盘账号异常，请检查", "error");
        }
      } catch (error) {
        setStatus(statusEl, error.message, "error");
      } finally {
        keepaliveBtn.disabled = false;
      }
    });
  }

  saveAppBtn.addEventListener("click", async () => {
    saveAppBtn.disabled = true;
    setStatus(statusEl, "正在加密保存应用配置…", "warn");
    try {
      const res = await api("/api/gdrive-accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_app",
          clientId: clientIdInput.value.trim(),
          clientSecret: clientSecretInput.value.trim(),
        }),
      });
      state.gdriveApp = res.app;
      clientSecretInput.value = "";
      renderAppStatus();
      appDetailsEl.open = false;
      setStatus(statusEl, "谷歌应用配置已保存，现在可以点击上方「一键网页授权连接谷歌云盘」绑定账号！", "success");
      toast("谷歌应用配置已保存", "success");
    } catch (error) {
      setStatus(statusEl, error.message, "error");
    } finally {
      saveAppBtn.disabled = false;
    }
  });

  startAuthBtn.addEventListener("click", () => {
    beginOAuth({
      mode: "new",
      name: spaceNameInput.value.trim(),
      rootFolderName: rootFolderInput.value.trim() || "爱搜云盘",
    });
  });

  connectionsEl.addEventListener("click", async (e) => {
    const renameBtn = e.target.closest("[data-gd-rename]");
    if (renameBtn) {
      renamingId = renameBtn.dataset.gdRename;
      renderGdriveConnections();
      return;
    }

    const cancelRenameBtn = e.target.closest("[data-gd-rename-cancel]");
    if (cancelRenameBtn) {
      renamingId = "";
      renderGdriveConnections();
      return;
    }

    const saveRenameBtn = e.target.closest("[data-gd-rename-save]");
    if (saveRenameBtn) {
      const id = saveRenameBtn.dataset.gdRenameSave;
      const input = connectionsEl.querySelector(`[data-gd-rename-input="${id}"]`);
      const cleaned = String(input?.value || "").trim();
      if (!cleaned) {
        setStatus(statusEl, "空间名称不能为空", "error");
        return;
      }
      saveRenameBtn.disabled = true;
      try {
        await api("/api/gdrive-accounts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "update_account", id, name: cleaned }),
        });
        renamingId = "";
        await loadGdriveAccounts();
        render();
        setStatus(statusEl, `已将空间更名为「${cleaned}」`, "success");
        toast("谷歌云盘空间名称已更新", "success");
      } catch (error) {
        saveRenameBtn.disabled = false;
        setStatus(statusEl, error.message, "error");
      }
      return;
    }

    const reauthBtn = e.target.closest("[data-gd-reauth]");
    if (reauthBtn) {
      const id = reauthBtn.dataset.gdReauth;
      await beginOAuth({ mode: "reauth", accountId: id });
      return;
    }

    const removeBtn = e.target.closest("[data-gd-remove]");
    if (removeBtn) {
      const id = removeBtn.dataset.gdRemove;
      const target = (state.gdriveAccounts || []).find((x) => x.id === id);
      const confirmed = await confirmAction({
        title: "移除谷歌云盘连接",
        target: target ? `${target.name}（${target.email || "谷歌云盘"}）` : id,
        message: "仅当该空间内已无任何文件或文件夹时才允许移除；移除后将彻底清除加密令牌，不会删除谷歌云盘本身的文件。",
        confirmLabel: "确认移除",
      });
      if (!confirmed) return;
      try {
        await api("/api/gdrive-accounts", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id }),
        });
        await loadGdriveAccounts();
        if (state.storage === "gdrive:" + id) setStorage("r2");
        setStatus(statusEl, "已移除谷歌云盘连接", "success");
        toast("谷歌云盘连接已移除", "success");
      } catch (error) {
        setStatus(statusEl, error.message, "error");
      }
    }
  });

  window.PanAdmin.setGdriveHelpers({ loadGdriveAccounts, selectedGdrive });
})();
