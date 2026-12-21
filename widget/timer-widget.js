"use strict";

// Widget flutuante do cronómetro — página local leve (sem Next/providers).
// O main process faz de broker: recebe snapshots da janela principal
// (timer:state:publish), cacheia e reenvia-os por IPC (ver lib/ipc.cjs).
// Ações (play/pause/remover/abrir) voltam pelo mesmo caminho.
(() => {
    const api = window.desktop;
    if (!api) return;

    const TICK_MS = 1000;
    // Janela acabada de abrir pode receber um snapshot vazio em cache antes
    // do publish otimista do play; dá uma margem curta antes de fechar.
    const EMPTY_INITIAL_CLOSE_DELAY_MS = 1500;

    const LABELS = {
        en: {
            pauseTimer: "Pause timer",
            startTimer: "Start timer",
            remove: "Stop and remove",
            expand: "Expand timers",
            minimize: "Minimize",
            minimizeLabel: "Minimize timer widget",
        },
        pt: {
            pauseTimer: "Pausar cronómetro",
            startTimer: "Iniciar cronómetro",
            remove: "Parar e remover",
            expand: "Expandir cronómetros",
            minimize: "Minimizar",
            minimizeLabel: "Minimizar widget do cronómetro",
        },
    };
    const labels = (navigator.language || "").toLowerCase().startsWith("pt")
        ? LABELS.pt
        : LABELS.en;

    const ICONS = {
        pause: '<svg fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"></rect><rect x="14" y="4" width="4" height="16" rx="1"></rect></svg>',
        play: '<svg fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"></path></svg>',
        remove: '<svg fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"></rect></svg>',
        expand: '<svg fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"></path></svg>',
        collapse: '<svg fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"></path></svg>',
    };

    let widgets = [];
    let expanded = true;
    let hasSeenWidgets = false;
    let initialCloseTimer = null;
    // Discipline o display perante clock skew (servidor à frente): o relógio
    // derivado do startedAt do servidor nunca fica negativo; o anchor local
    // garante que o cronómetro avança mesmo assim (igual ao useTaskTimer web).
    const anchors = new Map();

    function formatHms(totalSeconds) {
        const safe = Math.max(0, Math.floor(Number(totalSeconds) || 0));
        const h = Math.floor(safe / 3600);
        const m = Math.floor((safe % 3600) / 60);
        const s = safe % 60;
        return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    }

    function startedAtOf(widget) {
        const value = widget?.task?.myActiveTimerStartedAt;
        return typeof value === "string" && value ? value : null;
    }

    function sessionKey(widget) {
        const started = startedAtOf(widget);
        return started ? `${widget.task.id}:${started}` : null;
    }

    function syncAnchors() {
        const keys = new Set();
        for (const widget of widgets) {
            const key = sessionKey(widget);
            if (!key) continue;
            keys.add(key);
            if (!anchors.has(key)) anchors.set(key, Date.now());
        }
        for (const key of anchors.keys()) {
            if (!keys.has(key)) anchors.delete(key);
        }
    }

    function displaySeconds(widget) {
        const timeSpent = Number(widget?.task?.timeSpent) || 0;
        if (!widget?.running) return timeSpent;
        const key = sessionKey(widget);
        if (!key) return timeSpent;
        const now = Date.now();
        const startedMs = Date.parse(startedAtOf(widget));
        const serverSeconds = Number.isFinite(startedMs)
            ? Math.max(0, Math.floor((now - startedMs) / 1000))
            : 0;
        const anchorAt = anchors.get(key) ?? now;
        const anchoredSeconds = Math.max(0, Math.floor((now - anchorAt) / 1000));
        return timeSpent + Math.max(serverSeconds, anchoredSeconds);
    }

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function iconButton(iconMarkup, label, onClick) {
        const button = el("button", "icon-btn");
        button.type = "button";
        button.title = label;
        button.setAttribute("aria-label", label);
        // Ícone constante do próprio ficheiro; nunca dados do utilizador.
        button.innerHTML = iconMarkup;
        button.addEventListener("click", (event) => {
            event.stopPropagation();
            onClick();
        });
        return button;
    }

    function actionToggle(widget) {
        api.sendTimerAction({
            action: "toggle",
            taskId: widget.task.id,
            currentlyRunning: Boolean(widget.running),
        });
    }

    function actionRemove(widget) {
        api.sendTimerAction({
            action: "stop",
            taskId: widget.task.id,
            currentlyRunning: false,
        });
    }

    function actionOpen(widget) {
        api.sendTimerAction({
            action: "open-task",
            taskId: widget.task.id,
            currentlyRunning: false,
        });
    }

    function setExpanded(next) {
        if (expanded === next) return;
        expanded = next;
        api.setTimerWidgetExpanded(next);
        render();
    }

    function buildCard(widget, isFirst) {
        const { task, running } = widget;
        const card = el("div", isFirst ? "card drag" : "card");

        const row = el("div", "row");
        const info = el("div", "info");

        const titleButton = el("button", "title-btn", task.title || "");
        titleButton.type = "button";
        titleButton.title = task.title || "";
        titleButton.addEventListener("click", (event) => {
            event.stopPropagation();
            actionOpen(widget);
        });
        info.appendChild(titleButton);

        const metaText = [task.projectName, task.taskListName].filter(Boolean).join(" · ");
        const meta = el("p", "meta", metaText);
        meta.title = metaText;
        info.appendChild(meta);
        row.appendChild(info);

        const actions = el("div", "actions");
        const toggleLabel = `${running ? labels.pauseTimer : labels.startTimer}: ${task.title || ""}`;
        actions.appendChild(iconButton(running ? ICONS.pause : ICONS.play, toggleLabel, () => actionToggle(widget)));
        const removeLabel = `${labels.remove}: ${task.title || ""}`;
        actions.appendChild(iconButton(ICONS.remove, removeLabel, () => actionRemove(widget)));
        if (isFirst) {
            actions.appendChild(iconButton(ICONS.collapse, labels.minimizeLabel, () => setExpanded(false)));
        }
        row.appendChild(actions);
        card.appendChild(row);

        const time = el("p", running ? "time running" : "time", formatHms(displaySeconds(widget)));
        time.dataset.timeTask = task.id;
        card.appendChild(time);
        return card;
    }

    function buildExpandedPanel() {
        const panel = el("div", "panel");
        const list = el("div", "list");
        widgets.forEach((widget, index) => {
            list.appendChild(buildCard(widget, index === 0));
        });
        panel.appendChild(list);
        return panel;
    }

    function buildCompactPanel() {
        const featured = widgets.find((widget) => widget.running) || widgets[0];
        if (!featured) return el("div", "compact-panel");
        const { task, running } = featured;
        const card = el("div", "compact");

        const clock = el("span", "compact-time");
        clock.title = task.title || "";
        const value = el("span", running ? "value running" : "value", formatHms(displaySeconds(featured)));
        value.dataset.timeTask = task.id;
        clock.appendChild(value);
        if (widgets.length > 1) {
            const badge = el("span", "badge", `+${widgets.length - 1}`);
            clock.appendChild(badge);
        }
        card.appendChild(clock);

        const toggleLabel = `${running ? labels.pauseTimer : labels.startTimer}: ${task.title || ""}`;
        card.appendChild(iconButton(running ? ICONS.pause : ICONS.play, toggleLabel, () => actionToggle(featured)));
        card.appendChild(iconButton(ICONS.expand, labels.expand, () => setExpanded(true)));
        return card;
    }

    function reportSize() {
        const wrap = document.getElementById("wrap");
        const panelWrap = wrap?.firstElementChild;
        const first = panelWrap?.firstElementChild;
        if (!first) return;

        if (expanded) {
            const list = first.querySelector(".list");
            const cards = list ? Array.from(list.children) : [];
            const contentHeight = cards.reduce(
                (sum, child) => sum + child.getBoundingClientRect().height,
                0,
            );
            const height = contentHeight > 0 ? contentHeight : panelWrap.scrollHeight;
            api.setTimerWidgetHeight(Math.ceil(height));
        }
        api.setTimerWidgetWidth(Math.ceil(first.getBoundingClientRect().width));
    }

    function render() {
        const wrap = document.getElementById("wrap");
        if (!wrap) return;
        wrap.className = expanded ? "wrap" : "wrap compact-wrap";
        wrap.replaceChildren();

        const panelWrap = el("div", "panel-wrap");
        panelWrap.appendChild(expanded ? buildExpandedPanel() : buildCompactPanel());
        wrap.appendChild(panelWrap);

        requestAnimationFrame(reportSize);
    }

    function tick() {
        if (!widgets.length) return;
        for (const node of document.querySelectorAll("[data-time-task]")) {
            const widget = widgets.find((item) => item.task.id === node.dataset.timeTask);
            if (widget) node.textContent = formatHms(displaySeconds(widget));
        }
    }

    function handleState(raw) {
        widgets = Array.isArray(raw)
            ? raw.filter((item) => item && item.task && typeof item.task.id === "string")
            : [];
        syncAnchors();
        // Estado vazio já é autoritativo quando o widget já mostrou timers:
        // fecha de imediato, sem timeout de espera. Numa janela nova, pode ser
        // só o snapshot antigo em cache antes do publish do play — espera um
        // pouco antes de fechar.
        if (widgets.length === 0) {
            if (hasSeenWidgets) {
                api.closeTimerWidget();
                return;
            }
            if (!initialCloseTimer) {
                initialCloseTimer = setTimeout(() => {
                    initialCloseTimer = null;
                    api.closeTimerWidget();
                }, EMPTY_INITIAL_CLOSE_DELAY_MS);
            }
            return;
        }
        if (initialCloseTimer) {
            clearTimeout(initialCloseTimer);
            initialCloseTimer = null;
        }
        hasSeenWidgets = true;
        render();
        tick();
    }

    const resizeObserver = new ResizeObserver(() => reportSize());
    resizeObserver.observe(document.getElementById("wrap"));
    window.addEventListener("resize", reportSize);

    api.onTimerState(handleState);
    api.requestTimerState();
    setInterval(tick, TICK_MS);
})();
