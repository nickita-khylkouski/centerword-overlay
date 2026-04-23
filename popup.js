const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  opacity: 0.5,
  scale: 1
});

const enabledInput = document.querySelector("#enabled");
const opacityInput = document.querySelector("#opacity");
const scaleInput = document.querySelector("#scale");
const opacityValue = document.querySelector("#opacity-value");
const scaleValue = document.querySelector("#scale-value");
const refreshButton = document.querySelector("#refresh");
const statusElement = document.querySelector("#status");

init().catch((error) => {
  console.error("CenterWord popup failed", error);
  statusElement.textContent = `Popup failed: ${error.message}`;
});

async function init() {
  const settings = await chrome.storage.sync.get(DEFAULT_SETTINGS);
  enabledInput.checked = Boolean(settings.enabled);
  opacityInput.value = String(settings.opacity);
  scaleInput.value = String(settings.scale);
  renderSettingsLabels();

  enabledInput.addEventListener("change", saveSettings);
  opacityInput.addEventListener("input", saveSettings);
  scaleInput.addEventListener("input", saveSettings);
  refreshButton.addEventListener("click", refreshCurrentTab);

  await refreshStatus();
}

async function saveSettings() {
  const nextSettings = {
    enabled: enabledInput.checked,
    opacity: Number(opacityInput.value),
    scale: Number(scaleInput.value)
  };

  renderSettingsLabels();
  await chrome.storage.sync.set(nextSettings);
  await refreshStatus();
}

function renderSettingsLabels() {
  opacityValue.textContent = `${Math.round(Number(opacityInput.value) * 100)}%`;
  scaleValue.textContent = `${Math.round(Number(scaleInput.value) * 100)}%`;
}

async function refreshCurrentTab() {
  refreshButton.disabled = true;
  try {
    const tab = await getActiveTab();
    if (!tab?.id || !isYouTubeTab(tab)) {
      statusElement.textContent = "Open a YouTube video tab first.";
      return;
    }

    const response = await sendMessage(tab.id, { type: "centerword:refresh" });
    renderStatus(response);
  } finally {
    refreshButton.disabled = false;
  }
}

async function refreshStatus() {
  const tab = await getActiveTab();
  if (!tab?.id || !isYouTubeTab(tab)) {
    statusElement.textContent = "Open a YouTube watch page to use the overlay.";
    return;
  }

  try {
    const response = await sendMessage(tab.id, { type: "centerword:get-status" });
    renderStatus(response);
  } catch (error) {
    statusElement.textContent = `Could not reach content script: ${error.message}`;
  }
}

function renderStatus(response) {
  if (!response) {
    statusElement.textContent = "No response from the current tab.";
    return;
  }

  const lines = [response.statusText || "Ready"];
  if (response.sourceLabel && response.sourceLabel !== "None") {
    lines.push(`Source: ${response.sourceLabel}`);
  }
  if (response.captionTrackLabel && response.captionTrackLabel !== "None") {
    lines.push(`Track: ${response.captionTrackLabel}`);
  }
  if (response.cueCount) {
    lines.push(`Loaded ${response.cueCount} word cues`);
  }

  statusElement.textContent = lines.join(" • ");
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({
    active: true,
    currentWindow: true
  });
  return tab;
}

function isYouTubeTab(tab) {
  return typeof tab.url === "string" && tab.url.startsWith("https://www.youtube.com/");
}

function sendMessage(tabId, message) {
  return chrome.tabs.sendMessage(tabId, message);
}
