"use strict";

const { ipcMain, clipboard } = require("electron");

// IPC preload → main. Canales:
//   • notify                → toast nativo (window.desktop.notify)
//   • clipboard:write       → copia texto al portapapeles (navegador Electron)
//   • timer-widget:open / :close → abre/cierra la ventana flotante
//   • timer-widget:expand   → expande/colapsa (caja ↔ botón redondo)
//   • timer-widget:move     → arrastra la ventana según el delta del rato
//   • timer:state:publish   → la ventana principal publica el snapshot de timers
//   • timer:state:request   → el widget pide el último snapshot cacheado
//   • timer:action          → el widget envía una acción (toggle/stop/open-task)
//                             que el main reenvía a la ventana principal
//
// El main process es el broker entre las dos ventanas: guarda el último
// snapshot (aunque el widget aún no exista o la ventana principal esté
// escondida/recargando) y valida el remitente de cada canal.
function registerIpc({ onNotify, timerWidget, getMainWebContents, getWidgetWebContents }) {
    let timerState = null; // último snapshot serializado publicado por la ventana principal

    ipcMain.on("notify", (_evt, payload) => onNotify(payload));

    // En Electron `navigator.clipboard` no es fiable (contexto/permisos): se usa
    // el módulo nativo del main process. La web cae a navigator.clipboard.
    ipcMain.on("clipboard:write", (_evt, text) => {
        if (typeof text === "string") clipboard.writeText(text);
    });

    ipcMain.on("timer-widget:open", () => timerWidget.open());
    ipcMain.on("timer-widget:close", () => timerWidget.close());
    ipcMain.on("timer-widget:expand", (_evt, value) => timerWidget.setExpanded(value));
    ipcMain.on("timer-widget:move", (_evt, { dx = 0, dy = 0 } = {}) => timerWidget.moveBy(dx, dy));
    // O renderer mede o conteúdo e pede a altura do estado expandido.
    ipcMain.on("timer-widget:height", (_evt, height) => timerWidget.setContentHeight(height));
    ipcMain.on("timer-widget:width", (_evt, width) => timerWidget.setCompactWidth(width));

    // --- Puente de estado de los timers (ventana principal ↔ widget) ---
    ipcMain.on("timer:state:publish", (evt, widgets) => {
        const main = getMainWebContents();
        if (!main || evt.sender !== main) return;
        if (!Array.isArray(widgets)) return;
        timerState = widgets;
        const widget = getWidgetWebContents();
        if (widget && widget !== evt.sender) widget.send("timer:state", widgets);
    });

    ipcMain.on("timer:state:request", (evt) => {
        const widget = getWidgetWebContents();
        if (!widget || evt.sender !== widget) return;
        if (timerState !== null) evt.sender.send("timer:state", timerState);
    });

    ipcMain.on("timer:action", (evt, msg) => {
        const widget = getWidgetWebContents();
        if (!widget || evt.sender !== widget) return;
        if (!msg || typeof msg !== "object") return;
        const main = getMainWebContents();
        if (main) main.send("timer:action", msg);
    });
}

module.exports = { registerIpc };
