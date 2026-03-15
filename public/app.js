/* global io */
(function () {
  "use strict";

  const socket = io();

  // DOM elements
  const statePill = document.getElementById("state-pill");
  const queueBadge = document.getElementById("queue-badge");
  const chatList = document.getElementById("chat-list");
  const chatSearch = document.getElementById("chat-search");
  const emptyState = document.getElementById("empty-state");
  const messagesPanel = document.getElementById("messages-panel");
  const chatHeaderName = document.getElementById("chat-header-name");
  const messagesEl = document.getElementById("messages");
  const composer = document.getElementById("composer");
  const messageInput = document.getElementById("message-input");
  const statusText = document.getElementById("status-text");
  const qrImage = document.getElementById("qr-image");
  const btnClearQueue = document.getElementById("btn-clear-queue");
  const btnReboot = document.getElementById("btn-reboot");
  const btnLogout = document.getElementById("btn-logout");

  let activeChatId = null;
  let activeChatName = "";
  let allChats = [];
  const renderedMsgIds = new Set();

  // --- Queue size ---
  socket.on("queue-size", function (size) {
    if (size > 0) {
      queueBadge.textContent = "Q: " + size;
      queueBadge.classList.remove("hidden");
    } else {
      queueBadge.classList.add("hidden");
    }
  });

  // --- QR Code ---
  socket.on("qr", function (dataUrl) {
    if (dataUrl) {
      qrImage.src = dataUrl;
      qrImage.style.display = "block";
    } else {
      qrImage.removeAttribute("src");
      qrImage.style.display = "none";
    }
  });

  // --- Chat list ---
  socket.on("chats", function (chats) {
    allChats = chats;
    renderChats(chats);
  });

  function renderChats(chats) {
    var filter = chatSearch.value.toLowerCase();
    var filtered = filter
      ? chats.filter(function (c) { return c.name.toLowerCase().indexOf(filter) >= 0; })
      : chats;

    chatList.innerHTML = "";
    filtered.forEach(function (chat) {
      var li = document.createElement("li");
      li.className = "chat-item" + (chat.id === activeChatId ? " active" : "");
      li.dataset.id = chat.id;

      var nameSpan = document.createElement("span");
      nameSpan.className = "chat-name";
      nameSpan.textContent = chat.name;
      li.appendChild(nameSpan);

      if (chat.unreadCount > 0) {
        var badge = document.createElement("span");
        badge.className = "chat-unread";
        badge.textContent = chat.unreadCount;
        li.appendChild(badge);
      }

      li.addEventListener("click", function () {
        selectChat(chat.id, chat.name);
      });

      chatList.appendChild(li);
    });
  }

  chatSearch.addEventListener("input", function () {
    renderChats(allChats);
  });

  function selectChat(chatId, chatName) {
    activeChatId = chatId;
    activeChatName = chatName || chatId;
    chatHeaderName.textContent = activeChatName;

    var items = chatList.querySelectorAll(".chat-item");
    items.forEach(function (el) {
      el.classList.toggle("active", el.dataset.id === chatId);
    });

    emptyState.classList.add("hidden");
    messagesPanel.classList.remove("hidden");
    messagesEl.innerHTML = "";
    renderedMsgIds.clear();

    socket.emit("select-chat", chatId);
    messageInput.focus();
  }

  // --- Messages ---
  socket.on("messages", function (data) {
    if (data.chatId !== activeChatId) return;
    messagesEl.innerHTML = "";
    renderedMsgIds.clear();
    data.messages.forEach(function (msg) {
      appendMessage(msg);
    });
    scrollToBottom();
  });

  socket.on("new-message", function (data) {
    if (data.chatId !== activeChatId) return;
    appendMessage(data.message);
    scrollToBottom();
  });

  // --- Message ACK (ticks) ---
  socket.on("message-ack", function (data) {
    if (data.chatId !== activeChatId) return;
    var el = document.querySelector('[data-msg-id="' + CSS.escape(data.messageId) + '"] .message-ack');
    if (el) {
      var ticks = ["err", "⏳", "✓", "✓✓", "✓✓"];
      el.textContent = ticks[data.ack] || "";
      if (data.ack >= 3) el.classList.add("ack-delivered");
      if (data.ack >= 4) el.classList.add("ack-read");
    }
  });

  function appendMessage(msg) {
    if (msg.id && renderedMsgIds.has(msg.id)) return;
    if (msg.id) renderedMsgIds.add(msg.id);

    var div = document.createElement("div");
    div.className = "message " + (msg.fromMe ? "out" : "in");
    if (msg.id) div.dataset.msgId = msg.id;

    var bodyP = document.createElement("p");
    bodyP.style.margin = "0";

    if (msg.hasMedia) {
      bodyP.textContent = (msg.body || "[Media]") + " 📎";
    } else {
      bodyP.textContent = msg.body;
    }
    div.appendChild(bodyP);

    var metaDiv = document.createElement("div");
    metaDiv.className = "message-meta";

    var timeSpan = document.createElement("span");
    timeSpan.className = "message-time";
    timeSpan.textContent = formatTime(msg.timestamp);
    metaDiv.appendChild(timeSpan);

    if (msg.fromMe) {
      var ackSpan = document.createElement("span");
      ackSpan.className = "message-ack";
      ackSpan.textContent = "⏳";
      metaDiv.appendChild(ackSpan);
    }

    div.appendChild(metaDiv);
    messagesEl.appendChild(div);
  }

  function formatTime(ts) {
    var d = new Date(ts * 1000);
    var hours = d.getHours().toString().padStart(2, "0");
    var mins = d.getMinutes().toString().padStart(2, "0");
    return hours + ":" + mins;
  }

  function scrollToBottom() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  // --- Composer ---
  composer.addEventListener("submit", function (e) {
    e.preventDefault();
    var text = messageInput.value.trim();
    if (!text || !activeChatId) return;
    socket.emit("send-message", { chatId: activeChatId, text: text });
    messageInput.value = "";
    messageInput.focus();
  });

  // --- Control buttons ---
  function setControlsEnabled(enabled) {
    btnReboot.disabled = !enabled;
    btnLogout.disabled = !enabled;
    btnReboot.style.opacity = enabled ? "1" : "0.5";
    btnLogout.style.opacity = enabled ? "1" : "0.5";
  }

  btnClearQueue.addEventListener("click", function () {
    socket.emit("clear-queue");
  });

  btnReboot.addEventListener("click", function () {
    if (confirm("Reboot WhatsApp client? This will clear all cached data.")) {
      setControlsEnabled(false);
      socket.emit("reboot");
    }
  });

  btnLogout.addEventListener("click", function () {
    if (confirm("Logout from WhatsApp? You will need to scan QR again.")) {
      setControlsEnabled(false);
      socket.emit("logout");
    }
  });

  // Re-enable controls when state changes (reboot/logout finished)
  socket.on("state", function (state) {
    var labels = {
      starting: "Starting...",
      qr: "Scan QR",
      authenticated: "Authenticated",
      ready: "Ready",
      disconnected: "Disconnected"
    };
    statePill.textContent = labels[state] || state;
    statePill.className = "state-pill state-" + state;
    statusText.textContent =
      state === "qr"
        ? "Scan the QR code with your phone to connect."
        : state === "ready"
          ? "Connected and ready."
          : state === "authenticated"
            ? "Authenticated. Loading chats..."
            : state === "disconnected"
              ? "Disconnected. Click Reboot to reconnect."
              : "Initializing WhatsApp client...";

    // Re-enable controls once we reach a stable state
    if (state === "ready" || state === "qr" || state === "disconnected") {
      setControlsEnabled(true);
    }
  });

  // --- Server info/error ---
  socket.on("server-info", function (msg) {
    statusText.textContent = msg;
  });

  socket.on("server-error", function (msg) {
    alert(msg);
  });

  socket.on("queue-cleared", function (count) {
    statusText.textContent = "Queue cleared (" + count + " items removed).";
  });
})();
