"use strict";

// Preload (mundo aislado): expone `window.desktop` a la app e inyecta el shim
// en el MAIN WORLD de la página — porque el bus realtime de Omni (kova:realtime)
// despacha CustomEvents en el `window` del main world, no del aislado.

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("desktop", {
    platform: process.platform,
    isDesktop: true,
    // La página pide una notificación nativa → main process → Notification del SO.
    notify: (payload) => ipcRenderer.send("notify", payload),
    // Copia texto al portapapeles vía main process (navigator.clipboard no es
    // fiable en Electron). No-op-safe: si el main no responde, no rompe.
    copyText: (text) => ipcRenderer.send("clipboard:write", text),
    // Ventana flotante del cronómetro (siempre encima).
    openTimerWidget: () => ipcRenderer.send("timer-widget:open"),
    closeTimerWidget: () => ipcRenderer.send("timer-widget:close"),
    setTimerWidgetExpanded: (expanded) => ipcRenderer.send("timer-widget:expand", expanded),
    moveTimerWidget: (dx, dy) => ipcRenderer.send("timer-widget:move", { dx, dy }),
    setTimerWidgetHeight: (height) => ipcRenderer.send("timer-widget:height", height),
    setTimerWidgetWidth: (width) => ipcRenderer.send("timer-widget:width", width),
    // Deep link (OAuth Google): o main avisa por IPC; o renderer ouve e relê o
    // estado sem recarregar a página. Devolve uma função para cancelar.
    onDeepLink: (cb) => {
        const handler = (_e, payload) => cb(payload);
        ipcRenderer.on("deep-link", handler);
        return () => ipcRenderer.removeListener("deep-link", handler);
    },
    // --- Puente de estado de los timers (ventana principal ↔ main ↔ widget) ---
    // El main process cachea el último snapshot; así el widget no depende de
    // que la ventana principal esté despierta/cargada para recibir el estado.
    publishTimerState: (widgets) => ipcRenderer.send("timer:state:publish", widgets),
    requestTimerState: () => ipcRenderer.send("timer:state:request"),
    sendTimerAction: (msg) => ipcRenderer.send("timer:action", msg),
    onTimerState: (cb) => {
        const handler = (_e, widgets) => cb(widgets);
        ipcRenderer.on("timer:state", handler);
        return () => ipcRenderer.removeListener("timer:state", handler);
    },
    onTimerAction: (cb) => {
        const handler = (_e, msg) => cb(msg);
        ipcRenderer.on("timer:action", handler);
        return () => ipcRenderer.removeListener("timer:action", handler);
    },
    // El main avisa cuando la ventana del widget se cierra (para reabrirla si
    // todavía hay timers corriendo).
    onTimerWidgetClosed: (cb) => {
        const handler = () => cb();
        ipcRenderer.on("timer-widget:closed", handler);
        return () => ipcRenderer.removeListener("timer-widget:closed", handler);
    },
});

// Los mismos labels que front/src/modules/notification/domain/entities/Notification.entity.ts
// (NOTIFICATION_LABEL). Duplicados aquí para que el shell sea cero-cambios en la web.
const NOTIFICATION_LABELS = {
    TASK_ASSIGNED: "assigned you to a task",
    TASK_COMMENTED: "commented on a task",
    TASK_COMPLETED: "marked a task as done",
    TASK_IN_VALIDATION: "sent a task to validation",
    TASK_REOPENED: "reopened a task",
    EVENT_REMINDER: "reminds you about an event",
    EVENT_INVITED: "added you to an event",
    EVENT_REMOVED: "removed you from an event",
    EVENT_CANCELLED: "cancelled an event",
    GROUP_ADDED: "added you to a group chat",
    GROUP_MENTIONED: "mentioned you in a group chat",
    TEAM_ADDED: "added you to a team",
    TEAM_REMOVED: "removed you from a team",
    TASK_MENTIONED: "mentioned you in a comment",
    CHAT_MESSAGE: "sent you a message",
    GROUP_MESSAGE: "sent a message in a group chat",
    TASK_DELETED: "deleted a task",
    PROJECT_MEMBER_REMOVED: "removed you from a project",
    EVENT_UPDATED: "updated an event",
    GROUP_REMOVED: "removed you from a group chat",
    GROUP_DELETED: "deleted a group chat",
    WORKSPACE_INVITED: "invited you to a workspace",
    TASK_DUE_SOON: "reminds you about a task",
    PROJECT_DELETED: "deleted a project",
    WORKSPACE_MEMBER_REMOVED: "removed you from a workspace",
    CALL_INVITED: "invited you to a video call",
    VACATION_REVIEW_REQUESTED: "sent you a vacation request to review",
};

// Shim inyectado en el main world. Traduce en notificaciones nativas del SO:
//   1. El bus realtime de la app (kova:realtime, alimentado por el stream SSE
//      /notification/stream que la web mantiene abierto).
//   2. Un POLL FALLBACK a /notification/latest (auth por query token, misma
//      ruta que /stream): si el stream SSE de la app muere (horas en tray,
//      token, red), las notificaciones SIGUEN llegando al centro del SO.
//      El token/workspace/api se leen de la pushSession en IndexedDB (la misma
//      que usa el service worker). Dedupe compartido: nada tosta dos veces.
//   • Notifica SIEMPRE (apps de escritorio nativas como Teams/WhatsApp notifican
//     aunque la ventana esté enfocada). Solo se excluye la ventana de llamada
//     (window.opener).
const SHIM = `(() => {
    const LABELS = ${JSON.stringify(NOTIFICATION_LABELS)};
    const POLL_MS = 45000;        // cadencia del poll fallback
    const FIRST_POLL_DELAY_MS = 5000;
    const RECENT_WINDOW_MS = 120000; // solo tosta lo creado en los últimos 2 min
    const MAX_SEEN = 600;
    // Map id → timestamp (no Set): permite expirar SOLO las entradas viejas en
    // vez de vaciar todo el buffer (el seen.clear() re-tostaba el poll).
    const seen = new Map();

    function remember(id) {
        const now = Date.now();
        // Limpieza perezosa de ids fuera de la ventana reciente.
        for (const [key, ts] of seen) {
            if (now - ts > RECENT_WINDOW_MS) seen.delete(key);
        }
        // Cota dura: si aún se pasa, elimina los más antiguos (Map preserva
        // orden de inserción). Nunca vacía todo de golpe.
        while (seen.size > MAX_SEEN) {
            const oldest = seen.keys().next().value;
            if (oldest === undefined) break;
            seen.delete(oldest);
        }
        seen.set(id, now);
    }

    // --- Camino 1: bus realtime (SSE de la app) ---
    function fromBus(detail) {
        if (!detail || detail.type !== "NOTIFICATION") return;
        if (window.opener) return;
        const id = detail.notificationId || "";
        if (!id || seen.has(id)) return;
        remember(id);
        const type = detail.notificationType || "";
        const label = LABELS[type] || "you have a new notification";
        // El backend manda ya el texto bueno ("New message from Ana" + preview):
        // se usa tal cual. Si viene de un payload viejo sin texto, se compone con
        // el label ("Ana sent you a message").
        const title = typeof detail.title === "string" && detail.title.trim()
            ? detail.title
            : "Omni";
        let body = typeof detail.body === "string" ? detail.body.trim() : "";
        if (!body) {
            const actor = detail.data && typeof detail.data.actorName === "string"
                ? detail.data.actorName.trim()
                : "";
            body = actor
                ? actor + " " + label
                : label.charAt(0).toUpperCase() + label.slice(1);
        }
        if (window.desktop && typeof window.desktop.notify === "function") {
            // notificationId viaja al main process para deduplicar contra el
            // camino del poll (y viceversa): la misma notificación no debe
            // producir dos toasts nativos.
            window.desktop.notify({ title, body, notificationId: id });
        }
    }

    window.addEventListener("kova:realtime", (e) => {
        const detail = e && e.detail;
        if (detail && detail.type === "NOTIFICATION") fromBus(detail);
    });

    // --- Camino 2: poll fallback a /notification/latest ---
    function openDb() {
        return new Promise((resolve, reject) => {
            const req = indexedDB.open("omni_push_session", 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains("sessions")) db.createObjectStore("sessions");
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    async function readSession() {
        try {
            const db = await openDb();
            return await new Promise((resolve, reject) => {
                const tx = db.transaction("sessions", "readonly");
                const get = tx.objectStore("sessions").get("current");
                get.onsuccess = () => resolve(get.result || null);
                get.onerror = () => reject(get.error);
            });
        } catch {
            return null;
        }
    }

    async function pollLatest() {
        if (window.opener || !window.desktop) return;
        const session = await readSession();
        const token = session && session.notificationToken;
        const workspaceId = session && session.workspaceId;
        const apiUrl = session && session.apiUrl;
        if (!token || !workspaceId || !apiUrl) return;

        try {
            const url = apiUrl + "/notification/latest"
                + "?token=" + encodeURIComponent(token)
                + "&workspaceId=" + encodeURIComponent(workspaceId);
            const res = await fetch(url);
            if (!res.ok) return;
            const json = await res.json();
            const items = (json && json.payload && json.payload.notifications) || [];
            const cutoff = Date.now() - RECENT_WINDOW_MS;
            for (const n of items) {
                if (!n || !n.id || seen.has(n.id)) continue;
                const created = n.createdAt ? new Date(n.createdAt).getTime() : NaN;
                if (Number.isNaN(created) || created < cutoff) continue;
                remember(n.id);
                if (window.desktop && typeof window.desktop.notify === "function") {
                    window.desktop.notify({ title: n.title || "Omni", body: n.body || "", notificationId: n.id });
                }
            }
        } catch {
            // red/offline: el siguiente tick reintenta
        }
    }

    setTimeout(() => {
        pollLatest();
        setInterval(pollLatest, POLL_MS);
    }, FIRST_POLL_DELAY_MS);
})();`;

function injectShim() {
    const script = document.createElement("script");
    script.textContent = SHIM;
    (document.head || document.documentElement).appendChild(script);
    script.remove();
}

if (location.protocol !== "file:") {
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", injectShim, { once: true });
    } else {
        injectShim();
    }
}
