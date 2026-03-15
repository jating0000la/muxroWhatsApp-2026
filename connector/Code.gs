// ═══════════════════════════════════════════════════════════════════════════════
//  Muxro WhatsApp Sender — Google Apps Script for Google Sheets
//
//  Architecture (same as Muxro AI Connector — no tunnel needed):
//    Google Sheets → Browser-side fetch() → Connector (localhost:9200) → WhatsApp
//
//  SHEET STRUCTURE:
//    Data sheet:
//      Row 1: Headers (Mobile, Name, Email, FileId, Option 1...6, Status)
//      Col A: Phone number (with country code)
//      Col D: (Optional) Google Drive File ID to send as attachment
//      Col K: Status (auto-filled by script)
//      Other columns: Data for template $(Header) tags
//
//    DND sheet:
//      Col A: Phone numbers to exclude from sending
//
//    Templete sheet:
//      B1: Message template (supports $(HeaderName) tags from Data headers)
//      B2: Wait time (seconds) — big pause after every N messages
//      B3: After Msg count (N) — how many messages before the big pause
//      B4: Switch (On/Off)
//
//  TEMPLATE TAGS:
//    Use $(ColumnHeader) in Templete!B1 to insert values per row.
//    Example: "Hello $(Name), your order $(Option 1) is ready!"
//    Headers come from Row 1 of the Data sheet.
//
//  IMPORTANT: The Connector (localhost:9200) and WhatsApp Server (localhost:3000)
//  must both be running on your computer.
// ═══════════════════════════════════════════════════════════════════════════════

// ─── Configuration ──────────────────────────────────────────────────────────
var CONNECTOR_URL = "http://localhost:9200";

// ─── Menu ───────────────────────────────────────────────────────────────────
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("WhatsApp")
    .addItem("📤 Send Unsent Messages", "sendUnsentMessages")
    .addItem("📤 Send Selected Rows", "sendSelectedRows")
    .addSeparator()
    .addItem("ℹ️ Check Connection", "checkConnection")
    .addItem("📊 Queue Status", "showQueueStatus")
    .addSeparator()
    .addItem("🔄 Reset Status Column", "resetStatusColumn")
    .addItem("📖 Open Sidebar", "showSidebar")
    .addToUi();
}

// ═══════════════════════════════════════════════════════════════════════════════
//  SERVER-SIDE HELPERS
// ═══════════════════════════════════════════════════════════════════════════════

// ─── Read template settings from Templete sheet ─────────────────────────────
function getTemplateSettings_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var temp = ss.getSheetByName("Templete");
  if (!temp) return { error: "Sheet 'Templete' not found!" };
  return {
    messageTemplate: String(temp.getRange("B1").getValue() || ""),
    waitTime: Number(temp.getRange("B2").getValue()) || 20,
    msgCount: Number(temp.getRange("B3").getValue()) || 9,
    switchOn: String(temp.getRange("B4").getValue()).trim().toLowerCase() === "on"
  };
}

// ─── Sleep/gap settings (stored per user) ───────────────────────────────────
function getSettings() {
  var props = PropertiesService.getUserProperties();
  return {
    sleepTime: Number(props.getProperty("sleepTime") || 2),
    randomGap: Number(props.getProperty("randomGap") || 3)
  };
}

function saveSettings(sleepTime, randomGap) {
  var props = PropertiesService.getUserProperties();
  props.setProperty("sleepTime", String(Math.max(0, Number(sleepTime) || 0)));
  props.setProperty("randomGap", String(Math.max(0, Number(randomGap) || 0)));
  return "saved";
}

// ─── Read DND list into a lookup set ────────────────────────────────────────
function getDndSet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var dnd = ss.getSheetByName("DND");
  if (!dnd) return {};
  var lastRow = dnd.getLastRow();
  if (lastRow < 1) return {};
  var values = dnd.getRange(1, 1, lastRow, 1).getValues();
  var set = {};
  for (var i = 0; i < values.length; i++) {
    var v = String(values[i][0]).replace(/\D/g, "");
    if (v && v.length >= 7) set[v] = true;
  }
  return set;
}

// ─── Escape string for regex ────────────────────────────────────────────────
function escapeRegex_(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ─── Build payload for unsent rows ──────────────────────────────────────────
function getUnsentRowsData_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var dataSheet = ss.getSheetByName("Data");
  if (!dataSheet) return { error: "Sheet 'Data' not found!" };

  var tempSettings = getTemplateSettings_();
  if (tempSettings.error) return tempSettings;
  if (!tempSettings.switchOn) return { error: "Switch is OFF in Templete sheet. Set B4 to 'On' to send." };
  if (!tempSettings.messageTemplate) return { error: "No message template found in Templete!B1." };

  var lastRow = dataSheet.getLastRow();
  if (lastRow < 2) return { error: "No data rows in Data sheet." };

  var lastCol = Math.max(11, dataSheet.getLastColumn());
  var headers = dataSheet.getRange(1, 1, 1, lastCol).getValues()[0];
  var allData = dataSheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  var dndSet = getDndSet_();

  return buildPayload_(allData, 2, headers, tempSettings, dndSet, dataSheet, true);
}

// ─── Build payload for selected rows ────────────────────────────────────────
function getSelectedRowsData_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var dataSheet = ss.getSheetByName("Data");
  if (!dataSheet) return { error: "Sheet 'Data' not found!" };

  var activeSheet = ss.getActiveSheet();
  if (activeSheet.getName() !== "Data") {
    return { error: "Please switch to the 'Data' sheet and select rows." };
  }

  var range = dataSheet.getActiveRange();
  if (!range) return { error: "Please select rows to send." };

  var startRow = range.getRow();
  var numRows = range.getNumRows();
  if (startRow === 1) { startRow = 2; numRows--; }
  if (numRows <= 0) return { error: "No data rows selected." };

  var tempSettings = getTemplateSettings_();
  if (tempSettings.error) return tempSettings;
  if (!tempSettings.messageTemplate) return { error: "No message template found in Templete!B1." };

  var lastCol = Math.max(11, dataSheet.getLastColumn());
  var headers = dataSheet.getRange(1, 1, 1, lastCol).getValues()[0];
  var data = dataSheet.getRange(startRow, 1, numRows, lastCol).getValues();
  var dndSet = getDndSet_();

  return buildPayload_(data, startRow, headers, tempSettings, dndSet, dataSheet, false);
}

// ─── Core payload builder ───────────────────────────────────────────────────
function buildPayload_(data, startRow, headers, tempSettings, dndSet, dataSheet, skipSent) {
  var rows = [];
  var rowIndices = [];
  var dndCount = 0;

  for (var i = 0; i < data.length; i++) {
    var rowNum = startRow + i;
    var statusVal = String(data[i][10] || "").trim(); // Col K (index 10)

    // Skip already-processed rows when sending unsent
    if (skipSent && statusVal) continue;

    var phone = String(data[i][0]).replace(/\D/g, ""); // Col A = Mobile
    if (!phone || phone.length < 7) {
      dataSheet.getRange(rowNum, 11).setValue("❌ Invalid phone");
      continue;
    }

    // DND check
    if (dndSet[phone]) {
      dataSheet.getRange(rowNum, 11).setValue("DND");
      dndCount++;
      continue;
    }

    // Resolve $(Header) template tags
    var message = tempSettings.messageTemplate;
    for (var h = 0; h < headers.length; h++) {
      var headerName = String(headers[h]).trim();
      if (!headerName) continue;
      var cellValue = String(data[i][h] != null ? data[i][h] : "");
      var tag = new RegExp("\\$\\(" + escapeRegex_(headerName) + "\\)", "g");
      message = message.replace(tag, cellValue);
    }

    var fileId = String(data[i][3] || "").trim(); // Col D = FileId
    var row = { phone: phone, message: message };
    if (fileId) row.fileId = fileId;
    rows.push(row);
    rowIndices.push(rowNum);
  }

  if (rows.length === 0) {
    if (dndCount > 0) return { error: "All rows are DND (" + dndCount + " skipped)." };
    return { error: skipSent ? "No unsent rows found." : "No valid rows to send." };
  }

  // Mark rows as waiting
  for (var j = 0; j < rowIndices.length; j++) {
    dataSheet.getRange(rowIndices[j], 11).setValue("⏳ Waiting...");
  }
  SpreadsheetApp.flush();

  var settings = getSettings();

  return {
    rows: rows,
    rowIndices: rowIndices,
    sleepTime: settings.sleepTime,
    randomGap: settings.randomGap,
    waitTime: tempSettings.waitTime,
    msgCount: tempSettings.msgCount,
    dndSkipped: dndCount
  };
}

// ─── Get Google Drive file as base64 (called from browser per-row) ──────────
function getFileBase64(fileId) {
  try {
    // Extract ID from full Drive URL if needed
    var id = String(fileId).trim();
    var urlMatch = id.match(/\/d\/([a-zA-Z0-9_-]+)/);
    if (urlMatch) id = urlMatch[1];
    // Also strip any query params or trailing slashes
    id = id.replace(/[?#\/].*/g, "");
    if (!id) return { error: "Empty file ID" };

    var file = DriveApp.getFileById(id);
    var blob = file.getBlob();
    return {
      data: Utilities.base64Encode(blob.getBytes()),
      mimetype: blob.getContentType(),
      filename: file.getName()
    };
  } catch (err) {
    return { error: err.message };
  }
}

// ─── Write status to Data!K (column 11) ─────────────────────────────────────
function writeRowResult(rowIdx, status, detail) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var dataSheet = ss.getSheetByName("Data");
  if (dataSheet) {
    dataSheet.getRange(rowIdx, 11).setValue(status + (detail ? " " + detail : ""));
  }
}

// ─── Reset status column K ──────────────────────────────────────────────────
function resetStatusColumn() {
  var ui = SpreadsheetApp.getUi();
  var confirm = ui.alert("Reset", "Clear all status values in Column K (Data sheet)?", ui.ButtonSet.YES_NO);
  if (confirm !== ui.Button.YES) return;

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var dataSheet = ss.getSheetByName("Data");
  if (!dataSheet) { ui.alert("Data sheet not found!"); return; }

  var lastRow = dataSheet.getLastRow();
  if (lastRow >= 2) {
    dataSheet.getRange(2, 11, lastRow - 1, 1).clearContent();
  }
  ui.alert("✅ Status column cleared!");
}

// ═══════════════════════════════════════════════════════════════════════════════
//  MENU ACTIONS
// ═══════════════════════════════════════════════════════════════════════════════

function sendUnsentMessages() {
  var payload = getUnsentRowsData_();
  if (payload.error) {
    SpreadsheetApp.getUi().alert(payload.error);
    return;
  }
  openSendDialog_(payload);
}

function sendSelectedRows() {
  var payload = getSelectedRowsData_();
  if (payload.error) {
    SpreadsheetApp.getUi().alert(payload.error);
    return;
  }
  openSendDialog_(payload);
}

function openSendDialog_(payload) {
  var html = HtmlService.createHtmlOutput(getSendDialogHtml_(payload))
    .setWidth(520)
    .setHeight(450);
  SpreadsheetApp.getUi().showModalDialog(html, "Sending Messages...");
}

function getSendDialogHtml_(payload) {
  return '<!DOCTYPE html>\
<html><head><style>\
  body { font-family: Arial, sans-serif; padding: 20px; background: #f0f2f5; color: #111b21; }\
  .status { padding: 12px; border-radius: 8px; margin-bottom: 10px; font-size: 14px; }\
  .status.info { background: #d1ecf1; color: #0c5460; }\
  .status.success { background: #d4edda; color: #155724; }\
  .status.error { background: #f8d7da; color: #721c24; }\
  .spinner { display: inline-block; width: 16px; height: 16px; border: 2px solid #ccc; border-top-color: #25D366; border-radius: 50%; animation: spin 0.8s linear infinite; margin-right: 8px; vertical-align: middle; }\
  @keyframes spin { to { transform: rotate(360deg); } }\
  .progress-bar { width: 100%; height: 22px; background: #e0e0e0; border-radius: 11px; overflow: hidden; margin: 10px 0; }\
  .progress-fill { height: 100%; background: linear-gradient(90deg, #25D366, #128C7E); border-radius: 11px; transition: width 0.3s; width: 0%; }\
  .progress-text { font-size: 12px; color: #667781; text-align: center; margin-bottom: 6px; }\
  .log { max-height: 140px; overflow-y: auto; font-size: 11px; color: #667781; background: #fff; border: 1px solid #e0e0e0; border-radius: 6px; padding: 8px; margin-top: 8px; }\
  .log div { padding: 2px 0; border-bottom: 1px solid #f5f5f5; }\
  .log div:last-child { border-bottom: none; }\
  .summary { font-size: 12px; color: #667781; margin-top: 4px; }\
  button { padding: 10px 20px; background: #25D366; color: #fff; border: none; border-radius: 6px; font-size: 14px; cursor: pointer; margin-top: 10px; margin-right: 8px; }\
  button:hover { background: #1fb855; }\
  button.stop { background: #e74c3c; }\
  button.stop:hover { background: #c0392b; }\
</style></head><body>\
  <div id="msg" class="status info"><span class="spinner"></span> Sending ' + payload.rows.length + ' messages...' + (payload.dndSkipped > 0 ? ' (' + payload.dndSkipped + ' DND skipped)' : '') + '</div>\
  <div class="progress-text" id="progress-text">0 / ' + payload.rows.length + '</div>\
  <div class="progress-bar"><div class="progress-fill" id="progress-fill"></div></div>\
  <div class="summary" id="summary">Sent: 0 | Failed: 0 | Files: 0</div>\
  <div class="log" id="log"></div>\
  <button id="stopBtn" class="stop" onclick="stopSending()">⏹ Stop</button>\
  <button id="closeBtn" style="display:none" onclick="google.script.host.close()">Close</button>\
  <script>\
    var CONNECTOR = "' + CONNECTOR_URL + '";\
    var rows = ' + JSON.stringify(payload.rows) + ';\
    var rowIndices = ' + JSON.stringify(payload.rowIndices) + ';\
    var sleepTime = ' + payload.sleepTime + ';\
    var randomGap = ' + payload.randomGap + ';\
    var waitTime = ' + payload.waitTime + ';\
    var msgCount = ' + payload.msgCount + ';\
    var stopped = false;\
    var sent = 0, failed = 0, files = 0;\
    \
    function stopSending() { stopped = true; }\
    \
    function addLog(msg) {\
      var log = document.getElementById("log");\
      var d = document.createElement("div"); d.textContent = msg; log.appendChild(d);\
      log.scrollTop = log.scrollHeight;\
    }\
    \
    function updateProgress(current, total) {\
      var pct = Math.round((current / total) * 100);\
      document.getElementById("progress-fill").style.width = pct + "%";\
      document.getElementById("progress-text").textContent = current + " / " + total + " (" + pct + "%)";\
      document.getElementById("summary").textContent = "Sent: " + sent + " | Failed: " + failed + " | Files: " + files;\
    }\
    \
    function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }\
    \
    function getServerFile(fileId) {\
      return new Promise(function(resolve, reject) {\
        google.script.run\
          .withSuccessHandler(resolve)\
          .withFailureHandler(reject)\
          .getFileBase64(fileId);\
      });\
    }\
    \
    (async function() {\
      var total = rows.length;\
      var msgsSent = 0;\
      \
      for (var i = 0; i < total; i++) {\
        if (stopped) {\
          addLog("⏹ Stopped by user at " + (i + 1) + "/" + total);\
          for (var s = i; s < total; s++) {\
            google.script.run.writeRowResult(rowIndices[s], "⏹", "Stopped");\
          }\
          break;\
        }\
        \
        var row = rows[i];\
        google.script.run.writeRowResult(rowIndices[i], "⏳", "Sending...");\
        \
        try {\
          /* --- Send file first if FileId present --- */\
          if (row.fileId) {\
            addLog("📎 " + row.phone + " — loading file...");\
            try {\
              var fileData = await getServerFile(row.fileId);\
              if (fileData.error) {\
                addLog("⚠️ File error: " + fileData.error);\
              } else {\
                var fResp = await fetch(CONNECTOR + "/api/send/media-base64", {\
                  method: "POST",\
                  headers: { "Content-Type": "application/json" },\
                  body: JSON.stringify({\
                    phone: row.phone,\
                    data: fileData.data,\
                    mimetype: fileData.mimetype,\
                    filename: fileData.filename,\
                    caption: ""\
                  })\
                });\
                if (fResp.ok) {\
                  files++;\
                  addLog("📎 " + row.phone + " — file sent (" + fileData.filename + ")");\
                } else {\
                  var fErr = await fResp.json();\
                  addLog("⚠️ " + row.phone + " — file failed: " + (fErr.error || "error"));\
                }\
                await sleep(1000);\
              }\
            } catch (fEx) {\
              addLog("⚠️ " + row.phone + " — file error: " + fEx.message);\
            }\
          }\
          \
          /* --- Send text message --- */\
          var resp = await fetch(CONNECTOR + "/api/send/text", {\
            method: "POST",\
            headers: { "Content-Type": "application/json" },\
            body: JSON.stringify({ phone: row.phone, message: row.message })\
          });\
          var data = await resp.json();\
          if (resp.ok) {\
            sent++;\
            google.script.run.writeRowResult(rowIndices[i], "✅", "Sent");\
            addLog("✅ " + row.phone + " — sent");\
          } else {\
            failed++;\
            google.script.run.writeRowResult(rowIndices[i], "❌", data.error || "Failed");\
            addLog("❌ " + row.phone + " — " + (data.error || "Failed"));\
          }\
        } catch (err) {\
          failed++;\
          google.script.run.writeRowResult(rowIndices[i], "❌", "Connection error");\
          addLog("❌ " + row.phone + " — " + err.message);\
        }\
        \
        msgsSent++;\
        updateProgress(i + 1, total);\
        \
        /* --- Delay between messages --- */\
        if (i < total - 1 && !stopped) {\
          var delay = (sleepTime * 1000) + Math.floor(Math.random() * randomGap * 1000);\
          /* Big batch pause every msgCount messages */\
          if (msgCount > 0 && msgsSent % msgCount === 0) {\
            delay += waitTime * 1000;\
            addLog("⏸ Batch pause +" + waitTime + "s (every " + msgCount + " msgs)");\
          }\
          addLog("⏱ Waiting " + (delay / 1000).toFixed(1) + "s...");\
          await sleep(delay);\
        }\
      }\
      \
      var el = document.getElementById("msg");\
      el.className = "status success";\
      el.innerHTML = "✅ Done! Sent: " + sent + " | Failed: " + failed + " | Files: " + files + " | Total: " + total;\
      document.getElementById("stopBtn").style.display = "none";\
      document.getElementById("closeBtn").style.display = "inline-block";\
    })();\
  </script>\
</body></html>';
}

// ═══════════════════════════════════════════════════════════════════════════════
//  STATUS / CONNECTION DIALOGS
// ═══════════════════════════════════════════════════════════════════════════════

function checkConnection() {
  var html = HtmlService.createHtmlOutput(getStatusDialogHtml_("status"))
    .setWidth(400)
    .setHeight(200);
  SpreadsheetApp.getUi().showModalDialog(html, "Connection Status");
}

function showQueueStatus() {
  var html = HtmlService.createHtmlOutput(getStatusDialogHtml_("queue"))
    .setWidth(400)
    .setHeight(200);
  SpreadsheetApp.getUi().showModalDialog(html, "Queue Status");
}

function getStatusDialogHtml_(mode) {
  var endpoint = mode === "queue" ? "/api/queue" : "/api/status";
  return '<!DOCTYPE html>\
<html><head><style>\
  body { font-family: Arial, sans-serif; padding: 20px; background: #f0f2f5; color: #111b21; }\
  .status { padding: 12px; border-radius: 8px; font-size: 14px; }\
  .status.info { background: #d1ecf1; color: #0c5460; }\
  .status.success { background: #d4edda; color: #155724; }\
  .status.error { background: #f8d7da; color: #721c24; }\
  .spinner { display: inline-block; width: 16px; height: 16px; border: 2px solid #ccc; border-top-color: #25D366; border-radius: 50%; animation: spin 0.8s linear infinite; margin-right: 8px; vertical-align: middle; }\
  @keyframes spin { to { transform: rotate(360deg); } }\
  button { padding: 10px 20px; background: #667781; color: #fff; border: none; border-radius: 6px; font-size: 14px; cursor: pointer; margin-top: 12px; }\
</style></head><body>\
  <div id="msg" class="status info"><span class="spinner"></span> Connecting...</div>\
  <button onclick="google.script.host.close()">Close</button>\
  <script>\
    var CONNECTOR = "' + CONNECTOR_URL + '";\
    var mode = "' + mode + '";\
    \
    (async function() {\
      try {\
        var resp = await fetch(CONNECTOR + "' + endpoint + '");\
        var data = await resp.json();\
        var el = document.getElementById("msg");\
        el.className = "status success";\
        if (mode === "queue") {\
          el.innerHTML = "📊 Message Queue<br><br>Pending: " + (data.size || 0) + "<br>Processing: " + (data.processing ? "Yes" : "No");\
        } else {\
          el.innerHTML = "✅ Connector: Running<br>WhatsApp: " + (data.state || data.status || "unknown");\
        }\
      } catch (err) {\
        var el = document.getElementById("msg");\
        el.className = "status error";\
        el.innerHTML = "❌ Cannot reach connector!<br><br>Make sure the connector is running on localhost:9200<br><br>" + err.message;\
      }\
    })();\
  </script>\
</body></html>';
}

// ═══════════════════════════════════════════════════════════════════════════════
//  SIDEBAR UI
// ═══════════════════════════════════════════════════════════════════════════════

function showSidebar() {
  var html = HtmlService.createHtmlOutput(getSidebarHtml_())
    .setTitle("WhatsApp Sender")
    .setWidth(300);
  SpreadsheetApp.getUi().showSidebar(html);
}

function getSidebarHtml_() {
  var settings = getSettings();
  var tempSettings = getTemplateSettings_();
  var templateMsg = (tempSettings && !tempSettings.error) ? tempSettings.messageTemplate : "";
  var templatePreview = templateMsg.length > 80 ? templateMsg.substring(0, 80) + "..." : templateMsg;

  return '<!DOCTYPE html>\
<html>\
<head>\
  <style>\
    * { box-sizing: border-box; margin: 0; padding: 0; }\
    body { font-family: Arial, sans-serif; padding: 16px; background: #f0f2f5; color: #111b21; }\
    h3 { color: #25D366; margin-bottom: 12px; }\
    .section { background: #fff; border-radius: 8px; padding: 12px; margin-bottom: 12px; box-shadow: 0 1px 3px rgba(0,0,0,.08); }\
    .section h4 { font-size: 13px; color: #667781; margin-bottom: 8px; }\
    label { display: block; font-size: 12px; color: #667781; margin-bottom: 4px; margin-top: 8px; }\
    input, textarea, select { width: 100%; padding: 8px; border: 1px solid #d1d7db; border-radius: 6px; font-size: 13px; }\
    textarea { resize: vertical; min-height: 60px; }\
    .row { display: flex; gap: 8px; }\
    .row > div { flex: 1; }\
    button { width: 100%; padding: 10px; margin-top: 10px; background: #25D366; color: #fff; border: none; border-radius: 6px; font-size: 14px; font-weight: 600; cursor: pointer; }\
    button:hover { background: #1fb855; }\
    button.secondary { background: #667781; }\
    button.secondary:hover { background: #555; }\
    button.danger { background: #e74c3c; }\
    button.danger:hover { background: #c0392b; }\
    #status { margin-top: 12px; padding: 8px; border-radius: 6px; font-size: 12px; display: none; }\
    #status.success { display: block; background: #d4edda; color: #155724; }\
    #status.error { display: block; background: #f8d7da; color: #721c24; }\
    .info { font-size: 11px; color: #8696a0; margin-top: 8px; line-height: 1.5; }\
    .tag { display: inline-block; background: #e8f5e9; color: #2e7d32; padding: 2px 6px; border-radius: 4px; font-size: 11px; font-family: monospace; margin: 2px 1px; }\
    .preview { background: #fafafa; border: 1px solid #e0e0e0; border-radius: 6px; padding: 8px; font-size: 11px; color: #555; margin-top: 6px; white-space: pre-wrap; word-break: break-word; max-height: 60px; overflow: hidden; }\
    .kv { display: flex; justify-content: space-between; font-size: 12px; padding: 3px 0; }\
    .kv .k { color: #667781; }\
    .kv .v { font-weight: 600; color: #111b21; }\
  </style>\
</head>\
<body>\
  <h3>📱 WhatsApp Sender</h3>\
  \
  <div class="section">\
    <h4>Quick Send</h4>\
    <label>Phone (with country code)</label>\
    <input type="text" id="phone" placeholder="923001234567">\
    <label>Message</label>\
    <textarea id="message" placeholder="Hello from Google Sheets!"></textarea>\
    <button onclick="quickSend()">Send Message</button>\
  </div>\
  \
  <div class="section">\
    <h4>📋 Templete Sheet Settings</h4>\
    <div class="kv"><span class="k">Wait Time:</span><span class="v">' + (tempSettings.waitTime || "?") + 's</span></div>\
    <div class="kv"><span class="k">After Msgs:</span><span class="v">' + (tempSettings.msgCount || "?") + '</span></div>\
    <div class="kv"><span class="k">Switch:</span><span class="v">' + (tempSettings.switchOn ? "✅ On" : "❌ Off") + '</span></div>\
    <p class="info" style="margin-top:6px">Template preview:</p>\
    <div class="preview">' + templatePreview.replace(/</g, "&lt;").replace(/>/g, "&gt;") + '</div>\
    <p class="info">Edit these in the <b>Templete</b> sheet directly.</p>\
  </div>\
  \
  <div class="section">\
    <h4>⚙️ Per-Message Delay</h4>\
    <div class="row">\
      <div>\
        <label>Sleep Time (sec)</label>\
        <input type="number" id="sleepTime" min="0" step="1" value="' + settings.sleepTime + '" placeholder="2">\
      </div>\
      <div>\
        <label>Random Gap (sec)</label>\
        <input type="number" id="randomGap" min="0" step="1" value="' + settings.randomGap + '" placeholder="3">\
      </div>\
    </div>\
    <p class="info">Between each message: Sleep + random(0…Gap).<br>+ Big batch pause from Templete every N msgs.</p>\
    <button class="secondary" onclick="saveSettings()">💾 Save Settings</button>\
  </div>\
  \
  <div class="section">\
    <h4>📝 Template Tags</h4>\
    <p class="info">Use <span class="tag">$(HeaderName)</span> in Templete!B1 to insert values per row from the <b>Data</b> sheet.<br><br>\
    Example:<br><em>"Hello <span class="tag">$(Name)</span>, your <span class="tag">$(Option 1)</span> is ready!"</em><br><br>\
    Tags match Row 1 headers in the Data sheet.</p>\
  </div>\
  \
  <div class="section">\
    <h4>📊 Sheet Structure</h4>\
    <p class="info">\
      <b>Data</b>: Col A=Mobile, B=Name, C=Email, D=FileId, E-J=Options, K=Status<br>\
      <b>DND</b>: Col A=Phone numbers to skip<br>\
      <b>Templete</b>: B1=Message, B2=Wait time, B3=After N msgs, B4=Switch\
    </p>\
  </div>\
  \
  <div class="section">\
    <h4>Connection</h4>\
    <button class="secondary" onclick="checkConn()">Check Status</button>\
    <button class="secondary" onclick="checkQueue()">Queue Status</button>\
  </div>\
  \
  <div id="status"></div>\
  \
  <script>\
    var CONNECTOR = "' + CONNECTOR_URL + '";\
    \
    function setStatus(msg, type) {\
      var el = document.getElementById("status");\
      el.innerHTML = msg;\
      el.className = type;\
    }\
    \
    function saveSettings() {\
      var st = document.getElementById("sleepTime").value;\
      var rg = document.getElementById("randomGap").value;\
      google.script.run\
        .withSuccessHandler(function() { setStatus("✅ Settings saved!", "success"); })\
        .withFailureHandler(function(e) { setStatus("❌ " + e.message, "error"); })\
        .saveSettings(Number(st), Number(rg));\
    }\
    \
    async function quickSend() {\
      var phone = document.getElementById("phone").value.trim().replace(/\\D/g, "");\
      var message = document.getElementById("message").value.trim();\
      if (!phone || !message) { setStatus("Phone and message required", "error"); return; }\
      setStatus("⏳ Sending...", "success");\
      try {\
        var resp = await fetch(CONNECTOR + "/api/send/text", {\
          method: "POST",\
          headers: { "Content-Type": "application/json" },\
          body: JSON.stringify({ phone: phone, message: message })\
        });\
        var data = await resp.json();\
        if (resp.ok) {\
          setStatus("✅ Message queued!", "success");\
          document.getElementById("message").value = "";\
        } else {\
          setStatus("❌ " + (data.error || "Failed"), "error");\
        }\
      } catch (err) {\
        setStatus("❌ Connection error: " + err.message, "error");\
      }\
    }\
    \
    async function checkConn() {\
      setStatus("⏳ Checking...", "success");\
      try {\
        var resp = await fetch(CONNECTOR + "/api/status");\
        var data = await resp.json();\
        setStatus("✅ Connected — WhatsApp: " + (data.state || data.status || "unknown"), "success");\
      } catch (err) {\
        setStatus("❌ Cannot reach connector: " + err.message, "error");\
      }\
    }\
    \
    async function checkQueue() {\
      setStatus("⏳ Checking...", "success");\
      try {\
        var resp = await fetch(CONNECTOR + "/api/queue");\
        var data = await resp.json();\
        setStatus("📊 Pending: " + (data.size || 0) + " | Processing: " + (data.processing ? "Yes" : "No"), "success");\
      } catch (err) {\
        setStatus("❌ Connection error: " + err.message, "error");\
      }\
    }\
  </script>\
</body>\
</html>';
}
