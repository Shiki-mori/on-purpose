var OP = globalThis.OP || (globalThis.OP = {});

var waitingInterrupt = null;

function isHtmlDocument() {
  var type = document.contentType || "";
  if (type && type !== "text/html" && type !== "application/xhtml+xml") {
    return false;
  }
  if (document.documentElement && document.documentElement.namespaceURI !== "http://www.w3.org/1999/xhtml") {
    return false;
  }
  return true;
}

function onDocumentElement(done) {
  if (document.documentElement) {
    done();
    return;
  }
  var observer = new MutationObserver(function () {
    if (document.documentElement) {
      observer.disconnect();
      done();
    }
  });
  observer.observe(document, { childList: true });
}

function rememberInterrupt(payload) {
  waitingInterrupt = {
    interruptOptions: payload.interruptOptions || [],
    purposeContrast: payload.purposeContrast || null
  };
}

function presentInterrupt(payload) {
  waitingInterrupt = null;
  OP.showInterrupt(payload.interruptOptions || [], payload.purposeContrast || null);
}

function afterPurpose() {
  if (!waitingInterrupt) {
    return;
  }
  var payload = waitingInterrupt;
  waitingInterrupt = null;
  OP.showInterrupt(payload.interruptOptions, payload.purposeContrast);
}

function announceReady(restored) {
  var message = {
    type: OP.MESSAGE.contentReady,
    url: location.href
  };
  if (restored) {
    message.restored = true;
    message.purposeOpen = OP.isPurposeInquiryOpen();
  }
  chrome.runtime.sendMessage(message, function (response) {
    if (chrome.runtime.lastError || !response || !response.ok) {
      return;
    }
    if (response.blocked) {
      return;
    }
    if (restored) {
      waitingInterrupt = null;
      if (!response.showPurpose) {
        OP.dropPurposeInquiry();
      }
      if (response.showPurpose || !response.showInterrupt) {
        OP.dropInterrupt();
      }
    }
    if (response.snooze) {
      OP.applySnooze(response.snooze);
    }
    if (response.showInterrupt) {
      rememberInterrupt(response);
    }
    if (response.showPurpose) {
      OP.onPurposeInquiryClosed = afterPurpose;
      OP.showPurposeInquiry(response.purposes || []);
      return;
    }
    if (response.showInterrupt) {
      presentInterrupt(response);
    }
  });
}

if (!globalThis.__opContentBound) {
  globalThis.__opContentBound = true;
  if (isHtmlDocument()) {
    onDocumentElement(function () {
      if (isHtmlDocument()) {
        announceReady(false);
      }
    });

    // 前进、后退可能直接恢复旧文档，脚本不会重新注入，需要重新核对该显示什么。
    window.addEventListener("pageshow", function (event) {
      if (event.persisted) {
        announceReady(true);
      }
    });

    chrome.runtime.onMessage.addListener(function (message) {
      if (!message) {
        return;
      }
      if (message.type === OP.MESSAGE.listsChanged) {
        if (Array.isArray(message.purposes)) {
          OP.refreshPurposeInquiry(message.purposes);
        }
        if (Array.isArray(message.interruptOptions)) {
          if (waitingInterrupt) {
            waitingInterrupt.interruptOptions = message.interruptOptions;
          }
          OP.refreshInterrupt(message.interruptOptions);
        }
        return;
      }
      if ((message.type === OP.MESSAGE.snoozeSet || message.type === OP.MESSAGE.snoozeMove) && message.snooze) {
        OP.applySnooze(message.snooze);
        if (OP.snoozeActive()) {
          waitingInterrupt = null;
        }
        return;
      }
      if (message.type === OP.MESSAGE.showInterrupt) {
        if (OP.isPurposeInquiryOpen()) {
          rememberInterrupt(message);
          OP.onPurposeInquiryClosed = afterPurpose;
          return;
        }
        presentInterrupt(message);
      }
    });
  }
}
