/*
  Keep awake + diagnóstico da TV.

  TV: LG webOS (o navegador embutido se identifica como "Linux; NetCast; U ... SmartTV/10.0 Colt/2.0").
  O que mantém a TV fora do protetor de tela é um <video> realmente em reprodução. Aprendido nesta TV:
  - só há um canal de vídeo e ele é instável: às vezes o <video> fica "tocando" com o tempo preso em 0;
  - o arquivo que sempre tocou sozinho é 320x180, 12fps, H.264 baseline + AAC 22 kHz;
  - vídeo coberto pelo conteúdo não anda, então ele fica POR CIMA; a TV ignora opacity no vídeo (plano de
    hardware), por isso o arquivo é quase preto, na cor do fundo;
  - sintoma em aberto: depois de um tempo a página some (tela preta) e só o vídeo continua visível. O vídeo
    seguir em loop indica que o JavaScript continua vivo e que é a camada gráfica que deixa de ser desenhada.

  Por isso este script também:
  - mede se a página está sendo desenhada (requestAnimationFrame) e tenta se curar: recria o vídeo e força
    repintura; se não voltar, recarrega a página;
  - faz toda recarga de forma segura (window.sdxSafeReload, usado também pelo app.js): só recarrega se o site
    responder, porque sem rede a TV fica presa na tela de erro do navegador, e solta vídeo e imagens antes, para
    a página nova não disputar memória e o canal de vídeo com a antiga;
  - não recria o vídeo periodicamente (cada troca disputa o único canal de vídeo), só quando o tempo trava;
  - grava um diário de eventos em localStorage, visível em ?debug=1, com a tecla 0 do controle, ou em tv-log.html.

  Escrito em ES5 de propósito (navegadores de TV).
*/
(function keepAwake() {
  var VERSION = "v5";
  var SRC = "keep-awake-dark.mp4?v=20261106-3";
  var CHECK_MS = 10000; // verificação de vídeo e de desenho
  var RECREATE_GAP_MS = 5000; // pausa entre destruir e recriar (a TV demora a soltar o canal de vídeo)
  var HEARTBEAT_MS = 5000;
  var FROZEN_GAP_MS = 30000; // sinal de vida atrasado assim = a página ficou congelada (TV em espera, segundo plano)
  var RELOAD_RELEASE_MS = 1500; // espera entre soltar vídeo/imagens e recarregar
  var RELOAD_RETRY_MS = 60000; // site sem resposta: tenta recarregar de novo em 1 min
  var RELOAD_STUCK_MS = 30000; // a recarga não aconteceu: volta a operar normalmente
  var SITE_CHECK_TIMEOUT_MS = 10000;
  var HEAL_RECREATE_AFTER_MS = 20000; // sem desenhar há 20 s: recria vídeo + repinta
  var HEAL_RELOAD_AFTER_MS = 60000; // sem desenhar há 60 s: recarrega a página
  var HEAL_RELOAD_MIN_GAP_MS = 600000; // no máximo um reload de cura a cada 10 min
  var MIN_FRAMES = 3; // menos que isso em CHECK_MS = página não está sendo desenhada
  var HB_KEY = "sdx-keepawake-hb";
  var LOG_KEY = "sdx-tv-log";
  var HEAL_KEY = "sdx-tv-heal-reload";
  var REASON_KEY = "sdx-tv-reload-reason"; // motivo da recarga (sessionStorage), lido no próximo início
  var LOG_MAX = 150;

  var video = null;
  var released = false; // solto de propósito (slide em vídeo tocando)
  var recreating = false;
  var recreates = 0;
  var lastTime = 0;
  var stuckChecks = 0;
  var advancing = false;
  var lastError = "";
  var sessionStart = new Date().getTime();

  var rafCount = 0;
  var lastFrames = -1;
  var drawDeadSince = 0;
  var healStep = 0;
  var glState = "n/d";
  var glCanvas = null;
  var wakeLockState = "n/d";
  var debugBox = null;
  var reloadState = ""; // "", "checando site", "aguardando site" ou "recarregando"
  var lastBeatAt = 0;

  function now() { return new Date().getTime(); }
  function two(n) { return ("0" + n).slice(-2); }
  function fmt(ms) {
    var d = new Date(ms);
    return two(d.getDate()) + "/" + two(d.getMonth() + 1) + " " + two(d.getHours()) + ":" + two(d.getMinutes()) + ":" + two(d.getSeconds());
  }
  function dur(ms) {
    var s = Math.round(ms / 1000);
    if (s < 90) return s + "s";
    var m = Math.round(s / 60);
    if (m < 90) return m + "min";
    return (Math.round(m / 6) / 10) + "h";
  }
  function memMb() {
    try {
      var m = window.performance && performance.memory;
      return m && m.usedJSHeapSize ? Math.round(m.usedJSHeapSize / 1048576) : null;
    } catch (_) { return null; }
  }
  function visState() { return document.visibilityState || "?"; }

  // ---------- diário de eventos ----------
  function readLog() {
    try {
      var raw = localStorage.getItem(LOG_KEY);
      var arr = raw ? JSON.parse(raw) : [];
      return arr instanceof Array ? arr : [];
    } catch (_) { return []; }
  }
  // Eventos consecutivos com a mesma chave viram uma linha só, com contador.
  function logEvent(msg, key) {
    try {
      var log = readLog();
      var t = now();
      var last = log.length ? log[log.length - 1] : null;
      if (key && last && last.k === key) {
        last.n = (last.n || 1) + 1;
        last.t2 = t;
        last.m = msg;
      } else {
        log.push(key ? { t: t, m: msg, k: key } : { t: t, m: msg });
      }
      if (log.length > LOG_MAX) log = log.slice(log.length - LOG_MAX);
      localStorage.setItem(LOG_KEY, JSON.stringify(log));
    } catch (_) {}
  }
  function formatEntry(e) {
    return fmt(e.t) + "  " + e.m + (e.n > 1 ? "  (x" + e.n + ", último " + fmt(e.t2).slice(6) + ")" : "");
  }

  // ---------- vídeo ----------
  function createVideo() {
    if (video || reloadState === "recarregando") return;
    var v = document.createElement("video");
    v.id = "keep-awake-video";
    v.setAttribute("muted", ""); v.setAttribute("playsinline", ""); v.setAttribute("autoplay", ""); v.setAttribute("loop", "");
    v.setAttribute("aria-hidden", "true"); v.tabIndex = -1;
    v.muted = true; v.defaultMuted = true; v.loop = true; v.autoplay = true; v.preload = "auto";
    v.addEventListener("error", function () {
      lastError = "vídeo: erro " + (v.error ? v.error.code : "?") + " @" + fmt(now()).slice(6);
      logEvent("vídeo: erro de mídia " + (v.error ? v.error.code : "?"), "verr");
      scheduleRecreate();
    });
    v.src = SRC;
    document.body.appendChild(v);
    video = v;
    lastTime = 0; stuckChecks = 0;
    play();
  }

  function destroyVideo() {
    if (!video) return;
    var v = video; video = null;
    try { v.pause(); } catch (_) {}
    try { v.removeAttribute("src"); v.load(); } catch (_) {}
    if (v.parentNode) v.parentNode.removeChild(v);
  }

  function play() {
    if (!video) return;
    var r;
    try { r = video.play(); } catch (_) { return; }
    if (r && typeof r.catch === "function") r.catch(function () {});
  }

  function scheduleRecreate() {
    if (recreating || released) return;
    recreating = true;
    destroyVideo();
    forceRepaint();
    window.setTimeout(function () {
      recreating = false;
      if (!released) createVideo();
    }, RECREATE_GAP_MS);
  }

  // Invalida a tela inteira para obrigar o navegador a redesenhar a página.
  function forceRepaint() {
    try {
      var d = document.createElement("div");
      d.style.cssText = "position:fixed;left:0;top:0;width:100%;height:100%;background:rgba(0,0,0,0.01);" +
        "z-index:2147483646;pointer-events:none";
      document.body.appendChild(d);
      window.setTimeout(function () { if (d.parentNode) d.parentNode.removeChild(d); }, 300);
    } catch (_) {}
  }

  // Outro <video> da página (slide) em reprodução? Só há um canal de vídeo na TV.
  function slideVideoActive() {
    var all = document.getElementsByTagName("video");
    for (var i = 0; i < all.length; i++) {
      if (all[i].id !== "keep-awake-video" && !all[i].paused && !all[i].ended) return true;
    }
    return false;
  }

  function checkVideo() {
    if (reloadState === "recarregando") return;
    if (slideVideoActive()) {
      if (!released) { released = true; destroyVideo(); }
      advancing = false;
      return;
    }
    if (released) {
      released = false;
      window.setTimeout(function () { if (!released && !video && !recreating) createVideo(); }, RECREATE_GAP_MS);
      return;
    }
    if (!video) { if (!recreating) createVideo(); return; }
    if (video.paused || video.ended) play();
    var t = video.currentTime || 0;
    var progressed = (t - lastTime) > 1 || (lastTime > t && t > 1); // avanço normal ou loop reiniciado
    advancing = progressed;
    lastTime = t;
    if (progressed) { stuckChecks = 0; return; }
    stuckChecks++;
    if (stuckChecks >= 2) {
      lastError = "vídeo: tempo parado, recriado @" + fmt(now()).slice(6);
      logEvent("vídeo com tempo parado, recriado", "vstall");
      stuckChecks = 0;
      recreates++;
      scheduleRecreate();
    }
  }

  // ---------- a página está sendo desenhada? ----------
  function rafLoop() {
    rafCount++;
    window.requestAnimationFrame(rafLoop);
  }

  function healReloadAllowed() {
    try {
      var last = Number(localStorage.getItem(HEAL_KEY)) || 0;
      return now() - last > HEAL_RELOAD_MIN_GAP_MS;
    } catch (_) { return true; }
  }

  function checkDrawing() {
    if (reloadState === "recarregando") return;
    var frames = rafCount;
    rafCount = 0;
    lastFrames = frames;
    var vis = visState();
    if (frames >= MIN_FRAMES) {
      if (drawDeadSince) {
        logEvent("página voltou a ser desenhada após " + dur(now() - drawDeadSince) +
          (healStep ? " (depois da cura " + healStep + ")" : " (sozinha)"));
        drawDeadSince = 0;
        healStep = 0;
      }
      return;
    }
    if (!drawDeadSince) {
      drawDeadSince = now();
      healStep = 0;
      logEvent("página parou de ser desenhada (visibilidade=" + vis + ", foco=" + (document.hasFocus && document.hasFocus() ? "sim" : "não") +
        ", vídeo " + (advancing ? "andando" : "parado") + ", mem=" + memMb() + "MB, gpu=" + glState + ")");
      return;
    }
    if (vis !== "visible") return; // página em segundo plano: não há o que curar
    var dead = now() - drawDeadSince;
    if (healStep === 0 && dead >= HEAL_RECREATE_AFTER_MS) {
      healStep = 1;
      logEvent("cura 1: recriar vídeo e repintar");
      scheduleRecreate();
    } else if (healStep === 1 && dead >= HEAL_RELOAD_AFTER_MS && healReloadAllowed()) {
      healStep = 2;
      logEvent("cura 2: recarregar a página");
      try { localStorage.setItem(HEAL_KEY, String(now())); } catch (_) {}
      safeReload("cura");
    }
  }

  // ---------- recarga segura ----------
  // Testa o site de verdade (navigator.onLine não é confiável em navegador de TV).
  function checkSite(done) {
    var finished = false;
    function finish(ok, why) { if (!finished) { finished = true; done(ok, why); } }
    try {
      var xhr = new XMLHttpRequest();
      xhr.open("GET", window.location.pathname + "?ka=" + now(), true);
      xhr.timeout = SITE_CHECK_TIMEOUT_MS;
      xhr.onload = function () { finish(xhr.status >= 200 && xhr.status < 400, "HTTP " + xhr.status); };
      xhr.onerror = function () { finish(false, "sem rede"); };
      xhr.ontimeout = function () { finish(false, "sem resposta em " + (SITE_CHECK_TIMEOUT_MS / 1000) + "s"); };
      xhr.send();
    } catch (err) { finish(false, "erro " + (err && err.message)); }
  }

  function releaseForReload() {
    destroyVideo();
    var i;
    var vids = document.getElementsByTagName("video");
    for (i = vids.length - 1; i >= 0; i--) {
      try { vids[i].pause(); vids[i].removeAttribute("src"); vids[i].load(); } catch (_) {}
    }
    var stage = document.getElementById("slide-stage");
    var imgs = stage ? stage.getElementsByTagName("img") : [];
    for (i = imgs.length - 1; i >= 0; i--) {
      try { imgs[i].removeAttribute("src"); } catch (_) {}
    }
  }

  function safeReload(reason) {
    if (reloadState) return;
    reloadState = "checando site";
    checkSite(function (ok, why) {
      if (!ok) {
        reloadState = "aguardando site";
        logEvent("recarga (" + reason + ") adiada: site não respondeu (" + why + ")", "reload-wait");
        window.setTimeout(function () { reloadState = ""; safeReload(reason); }, RELOAD_RETRY_MS);
        return;
      }
      reloadState = "recarregando";
      heartbeat();
      try { sessionStorage.setItem(REASON_KEY, reason); } catch (_) {}
      releaseForReload();
      window.setTimeout(function () { window.location.reload(); }, RELOAD_RELEASE_MS);
      window.setTimeout(function () {
        logEvent("recarga (" + reason + ") não aconteceu, página segue");
        try { sessionStorage.removeItem(REASON_KEY); } catch (_) {}
        reloadState = "";
      }, RELOAD_RELEASE_MS + RELOAD_STUCK_MS);
    });
  }
  window.sdxSafeReload = safeReload;

  // O conteúdo da página está no lugar? Cobre o caso em que a página segue sendo desenhada, mas vazia.
  function styleProblem(el, name) {
    var cs = window.getComputedStyle(el);
    if (cs.display === "none") return name + " display:none";
    if (cs.visibility === "hidden") return name + " visibility:hidden";
    if (Number(cs.opacity) < 0.5) return name + " quase transparente";
    var r = el.getBoundingClientRect();
    if (r.width < 50 || r.height < 50) return name + " tamanho " + Math.round(r.width) + "x" + Math.round(r.height);
    return "";
  }
  function contentProblem() {
    try {
      if (/[?&]preview=/.test(window.location.search)) return "";
      var problem = styleProblem(document.body, "body");
      if (problem) return problem;
      var shell = document.querySelector(".tv-shell");
      if (!shell) return "sem .tv-shell";
      problem = styleProblem(shell, "tv-shell");
      if (problem) return problem;
      var stage = document.getElementById("slide-stage");
      if (!stage) return "sem palco";
      problem = styleProblem(stage, "palco");
      if (problem) return problem;
      var slide = stage.lastElementChild;
      if (!slide) return "palco vazio";
      if (slide.tagName === "IMG" && (!slide.complete || !slide.naturalWidth)) return "imagem do slide não carregada";
      problem = styleProblem(slide, "slide");
      if (problem) return problem;
      var news = document.getElementById("news-stage");
      if (news && !news.firstElementChild) return "painel de notícias vazio";
      return "";
    } catch (err) { return "erro na verificação: " + err.message; }
  }
  var contentBadChecks = 0;
  var contentBad = false;
  var contentState = "ok";
  function checkContent() {
    if (reloadState === "recarregando") return;
    var problem = contentProblem();
    if (problem) {
      // só conta como anormal o MESMO problema em verificações seguidas
      contentBadChecks = problem === contentState ? contentBadChecks + 1 : 1;
      contentState = problem;
      // duas verificações seguidas, para não acusar a troca de slide
      if (contentBadChecks >= 2) { contentBad = true; logEvent("conteúdo anormal: " + problem, "content:" + problem); }
      return;
    }
    if (contentBad) logEvent("conteúdo normal de novo");
    contentBad = false;
    contentBadChecks = 0;
    contentState = "ok";
  }

  // Sonda de GPU: um contexto WebGL mínimo avisa quando o processo gráfico do navegador cai.
  function startGlProbe() {
    try {
      var c = document.createElement("canvas");
      c.width = 2; c.height = 2;
      var gl = c.getContext("webgl") || c.getContext("experimental-webgl");
      if (!gl) { glState = "sem webgl"; return; }
      glState = "ok";
      c.addEventListener("webglcontextlost", function (ev) {
        ev.preventDefault();
        glState = "PERDIDO";
        logEvent("GPU: contexto gráfico perdido (mem=" + memMb() + "MB)", "gl-lost");
      }, false);
      c.addEventListener("webglcontextrestored", function () {
        glState = "ok";
        logEvent("GPU: contexto gráfico restaurado", "gl-rest");
      }, false);
      glCanvas = c; // mantém a referência viva
    } catch (_) { glState = "erro"; }
  }

  function tryWakeLock() {
    try {
      if (!("wakeLock" in navigator)) { wakeLockState = "não suportado"; return; }
      wakeLockState = "pedindo";
      navigator.wakeLock.request("screen").then(function (lock) {
        wakeLockState = "ATIVO";
        lock.addEventListener("release", function () { wakeLockState = "liberado"; });
      }, function (err) {
        wakeLockState = "recusado (" + (err && err.name ? err.name : "?") + ")";
      });
    } catch (_) { wakeLockState = "erro"; }
  }

  // ---------- sinal de vida ----------
  function heartbeat() {
    var t = now();
    if (lastBeatAt && t - lastBeatAt > FROZEN_GAP_MS) {
      logEvent("página ficou congelada por " + dur(t - lastBeatAt) + " (desde " + fmt(lastBeatAt).slice(6) +
        "; agora visibilidade=" + visState() + ")", "frozen");
    }
    lastBeatAt = t;
    try {
      localStorage.setItem(HB_KEY, JSON.stringify({
        ver: VERSION, start: sessionStart, last: t, advancing: advancing, recreates: recreates,
        frames: lastFrames, vis: visState(), mem: memMb(), gl: glState, wl: wakeLockState, content: contentState,
        rl: reloadState
      }));
    } catch (_) {}
  }

  function logBoot() {
    var prev = null;
    var reason = null;
    try { var raw = localStorage.getItem(HB_KEY); if (raw) prev = JSON.parse(raw); } catch (_) {}
    try { reason = sessionStorage.getItem(REASON_KEY); sessionStorage.removeItem(REASON_KEY); } catch (_) {}
    var gap = prev && prev.last ? now() - prev.last : null;
    if (gap !== null && gap > 30000) {
      logEvent("página ficou sem rodar por " + dur(gap) + " (último sinal " + fmt(prev.last) + "; naquele momento: vídeo " +
        (prev.advancing ? "andando" : "parado") + ", desenho " + prev.frames + " quadros/10s, visibilidade=" + prev.vis +
        ", mem=" + prev.mem + "MB" + (prev.rl ? ", recarga: " + prev.rl : "") + ")");
    }
    var navType = -1;
    try { navType = performance.navigation.type; } catch (_) {}
    var how = reason ? "reload: " + reason : (navType === 1 ? "reload" : "abertura");
    var routine = reason && gap !== null && gap <= 30000;
    var size = window.innerWidth + "x" + window.innerHeight + "@" + (window.devicePixelRatio || 1);
    logEvent("início " + VERSION + " (" + how + ") tela " + size, routine ? "boot-" + reason : null);
  }

  function attachEventLogging() {
    // Ao sair da página (reload) o navegador também dispara "hidden": isso não é um evento da TV, então não entra no diário.
    var unloading = false;
    function markUnloading() { unloading = true; heartbeat(); }
    window.addEventListener("beforeunload", markUnloading);
    window.addEventListener("pagehide", markUnloading);
    document.addEventListener("visibilitychange", function () {
      var reloading = false;
      try { reloading = !!sessionStorage.getItem(REASON_KEY); } catch (_) {}
      if (!unloading && !reloading) logEvent("visibilidade mudou para " + visState());
      if (visState() === "visible") play();
    });
    window.addEventListener("blur", function () { logEvent("janela perdeu o foco", "blur"); });
    window.addEventListener("focus", function () { logEvent("janela ganhou o foco", "focus"); });
    document.addEventListener("freeze", function () { logEvent("navegador congelou a página", "freeze"); heartbeat(); });
    document.addEventListener("resume", function () { logEvent("navegador retomou a página", "resume"); });
    window.addEventListener("offline", function () { logEvent("rede caiu (offline)", "net-off"); });
    window.addEventListener("online", function () { logEvent("rede voltou (online)", "net-on"); });
    // Em captura, para pegar também recursos que não carregam (imagem, script, CSS).
    window.addEventListener("error", function (ev) {
      var t = ev && ev.target;
      if (t && t !== window && t.tagName) {
        if (t.id === "keep-awake-video") return; // já registrado em createVideo
        var src = String(t.currentSrc || t.src || t.href || "").replace(/[?#].*$/, "").replace(/^.*\//, "").slice(0, 60);
        logEvent("recurso não carregou: <" + t.tagName.toLowerCase() + "> " + src, "res:" + src);
        return;
      }
      var msg = String(ev && ev.message ? ev.message : "erro").slice(0, 90);
      var file = String(ev && ev.filename ? ev.filename : "").replace(/[?#].*$/, "").replace(/^.*\//, "").slice(0, 40);
      // "Script error." sem arquivo = script de outra origem (não é app.js nem keep-awake.js).
      logEvent("erro JS: " + msg + (file ? " em " + file + ":" + ev.lineno : " (script de fora da página)"), "err:" + msg);
    }, true);
    window.addEventListener("unhandledrejection", function (ev) {
      var msg = String(ev && ev.reason && ev.reason.message ? ev.reason.message : ev && ev.reason).slice(0, 90);
      logEvent("promessa rejeitada: " + msg, "rej:" + msg);
    });
    document.addEventListener("keydown", function (ev) {
      var code = ev.keyCode || ev.which;
      logEvent("tecla do controle: " + code, "key");
      if (code === 48 || code === 96 || code === 406) toggleDebugPanel(); // 0 ou botão azul
    });
  }

  // ---------- painel de diagnóstico: ?debug=1 ou tecla 0 ----------
  function renderDebug() {
    if (!debugBox) return;
    var v = video;
    var log = readLog();
    var tail = log.slice(Math.max(0, log.length - 8));
    var lines = [];
    for (var i = 0; i < tail.length; i++) lines.push(formatEntry(tail[i]));
    debugBox.textContent =
      "keep-awake " + VERSION + "  ligado há " + dur(now() - sessionStart) + "  agora " + fmt(now()) + "\n" +
      "vídeo: " + (v ? (v.paused ? "PAUSADO" : "tocando") + " t=" + (v.currentTime || 0).toFixed(1) +
        (advancing ? "  ANDANDO" : "  parado") : (released ? "solto p/ slide" : "recriando…")) +
        "   recriações: " + recreates + "   recarga: " + (reloadState || "nenhuma") + "\n" +
      "desenho: " + (lastFrames < 0 ? "medindo…" : lastFrames + " quadros/10s") + "   visibilidade: " + visState() +
        "   gpu: " + glState + "   mem: " + (memMb() === null ? "n/d" : memMb() + " MB") + "\n" +
      "conteúdo: " + contentState + "   wakeLock: " + wakeLockState + "   último evento de vídeo: " + (lastError || "nenhum") + "\n" +
      "--- diário (últimos " + tail.length + " de " + log.length + ") ---\n" + lines.join("\n") + "\n" +
      "UA: " + navigator.userAgent.slice(-75);
  }
  function toggleDebugPanel() {
    if (debugBox) {
      if (debugBox.parentNode) debugBox.parentNode.removeChild(debugBox);
      debugBox = null;
      return;
    }
    debugBox = document.createElement("div");
    debugBox.id = "keep-awake-debug";
    debugBox.style.cssText =
      "position:fixed;left:8px;bottom:8px;z-index:2147483647;padding:6px 10px;font:13px/1.4 monospace;" +
      "color:#0f0;background:rgba(0,0,0,.85);border:1px solid #0f0;white-space:pre;pointer-events:none;max-width:96%;overflow:hidden";
    document.body.appendChild(debugBox);
    renderDebug();
  }

  var booted = false;
  function boot() {
    if (booted) return;
    booted = true;
    logBoot();
    attachEventLogging();
    startGlProbe();
    tryWakeLock();
    createVideo();
    window.requestAnimationFrame(rafLoop);
    window.setInterval(function () { checkVideo(); checkDrawing(); checkContent(); }, CHECK_MS);
    window.setInterval(heartbeat, HEARTBEAT_MS);
    window.setInterval(renderDebug, 1000);
    heartbeat();
    if (/[?&]debug=1/.test(window.location.search)) toggleDebugPanel();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
