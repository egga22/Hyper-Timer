(() => {
  "use strict";
  const $ = (s, el=document) => el.querySelector(s);
  const $$ = (s, el=document) => [...el.querySelectorAll(s)];
  const now = () => Date.now();
  function registerServiceWorker(){
    if (!("serviceWorker" in navigator)) return;
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(err => {
        console.warn("Service worker registration failed", err);
      });
    });
  }

  const pad2 = n => String(n).padStart(2, "0");
  const pad3 = n => String(n).padStart(3, "0");
  const DAY_MS = 86400000;
  const WEEK_MS = 7 * DAY_MS;
  const clamp = (v,a,b) => Math.min(b, Math.max(a, v));
  const uid = (p="id_") => p + Math.random().toString(36).slice(2);
  function stringToNotificationId(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash | 0; // Convert to 32-bit integer
    }
    return Math.abs(hash);
  }
  // Timer ordering and in-memory trigger bookkeeping are independent of user edits.
  function timerSyncIndex(list) {
    return new Map(list.map(timer => {
      const { _prevRem, _firedMap, _kMap, ...data } = timer;
      const signature = JSON.stringify(data, (_, value) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return value;
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
      });
      return [String(timer.id), signature];
    }));
  }

  function mergeTimerChanges(baseline, local, remote) {
    const draft = timerSyncIndex(local);
    const cloud = timerSyncIndex(remote);
    const result = new Map(remote.map(timer => [String(timer.id), timer]));
    const localById = new Map(local.map(timer => [String(timer.id), timer]));
    let conflict = false;
    let changed = false;
    for (const id of new Set([...baseline.keys(), ...draft.keys()])) {
      const before = baseline.get(id);
      const after = draft.get(id);
      if (before === after || after === cloud.get(id)) continue;
      if (before !== cloud.get(id)) {
        conflict = true;
        continue;
      }
      if (after === undefined) result.delete(id);
      else result.set(id, localById.get(id));
      changed = true;
    }
    return { timers: [...result.values()], changed, conflict };
  }

  function parseFlexibleTimestamp(raw) {
    if (raw == null) return NaN;
    if (typeof raw === "number") {
      return Number.isFinite(raw) ? raw : NaN;
    }
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed) return NaN;
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric)) return numeric;
      const parsed = Date.parse(trimmed);
      return Number.isFinite(parsed) ? parsed : NaN;
    }
    if (typeof raw === "object") {
      if (Object.prototype.hasOwnProperty.call(raw, "$date")) {
        return parseFlexibleTimestamp(raw.$date);
      }
      if (Object.prototype.hasOwnProperty.call(raw, "$numberLong")) {
        return parseFlexibleTimestamp(raw.$numberLong);
      }
      if (typeof raw.valueOf === "function" && raw.valueOf !== Object.prototype.valueOf) {
        const value = raw.valueOf();
        if (value !== raw) {
          return parseFlexibleTimestamp(value);
        }
      }
    }
    return NaN;
  }

  function normalizeWeekStartTimestamp(raw) {
    const ts = parseFlexibleTimestamp(raw);
    if (!Number.isFinite(ts)) return NaN;
    const dt = new Date(ts);
    if (!Number.isFinite(dt.getTime())) return NaN;
    dt.setHours(0, 0, 0, 0);
    dt.setDate(dt.getDate() - dt.getDay());
    return dt.getTime();
  }
  function normalizeColorString(str, fallback="#6c7bff"){
    if (typeof str === "string"){
      const trimmed = str.trim();
      const match = trimmed.match(/^#?([0-9a-fA-F]{6})$/);
      if (match) return "#" + match[1].toLowerCase();
    }
    if (typeof fallback === "string" && fallback !== str){
      const trimmed = fallback.trim();
      const match = trimmed.match(/^#?([0-9a-fA-F]{6})$/);
      if (match) return "#" + match[1].toLowerCase();
    }
    return "#6c7bff";
  }

  // --- START: Authentication and Sync Configuration ---
  const cloud = window.HyperTimerCloud;

  let currentUser = null;
  let syncInFlight = null;
  let queuedTimerSync = false;
  let verifiedTimerBoard = false;
  let displayedTimerBaseline = new Map();
  let timerSyncEpoch = 0;
  const syncStorageKey = (kind, account) => `hyperTimer_sync_${kind}_${account}`;

  function activeSyncBaseline(account) {
    const raw = localStorage.getItem(syncStorageKey("base", account));
    return raw === null ? null : new Map(JSON.parse(raw));
  }

  function archiveSyncBoard(account, list) {
    const key = syncStorageKey("recovery", account);
    const history = JSON.parse(localStorage.getItem(key) || "[]");
    if (JSON.stringify(history[0]?.timers) === JSON.stringify(list)) return;
    history.unshift({ savedAt: Date.now(), timers: list });
    localStorage.setItem(key, JSON.stringify(history.slice(0, 3)));
  }

  function renderSyncRecovery() {
    const history = currentUser ? JSON.parse(localStorage.getItem(syncStorageKey("recovery", currentUser.id)) || "[]") : [];
    $("#syncRecoveryOpen").hidden = history.length === 0;
    $("#syncRecoveryVersion").replaceChildren(...history.map((item, index) => new Option(
      `${new Date(item.savedAt).toLocaleString()} · ${item.timers.length} timers`, index
    )));
  }
  // --- END: Authentication and Sync Configuration ---

  const grid = $("#grid");
  const editor = $("#editor");
  const addBtn = $("#addBtn");
  const fab = $("#fab");
  const exportBtn = $("#exportBtn");
  const importInput = $("#importInput");
  const templateMenu = $("#templateMenu");
  const tplBtn = $("#tplBtn");

  let fallbackFullscreenCard = null;
  let previousNativeFullscreenCard = null;
  const fullscreenRedrawCards = new Set();
  let fullscreenRedrawFrame = null;

  function scheduleFullscreenRedraw(card){
    if (!card) return;
    fullscreenRedrawCards.add(card);
    if (fullscreenRedrawFrame !== null) return;
    fullscreenRedrawFrame = requestAnimationFrame(() => {
      fullscreenRedrawFrame = null;
      fullscreenRedrawCards.forEach(target => {
        if (!target.isConnected) return;
        const timer = timers.find(t => String(t.id) === target.dataset.id);
        const canvas = target.querySelector('.canvaswrap > canvas');
        if (!timer || !canvas) return;
        const style = target.dataset.displayStyle || timer.style;
        drawVisual(canvas, style === timer.style ? timer : { ...timer, style });
      });
      fullscreenRedrawCards.clear();
    });
  }

  function handleNativeFullscreenChange(){
    const active = activeNativeFullscreenElement();
    scheduleFullscreenRedraw(previousNativeFullscreenCard);
    scheduleFullscreenRedraw(active);
    previousNativeFullscreenCard = active;
    if (!active) requestAnimationFrame(returnToBoard);
    updateScreenAwake();
  }
  document.addEventListener('fullscreenchange', handleNativeFullscreenChange);
  document.addEventListener('webkitfullscreenchange', handleNativeFullscreenChange);
  document.addEventListener('MSFullscreenChange', handleNativeFullscreenChange);
  window.addEventListener('resize', () => {
    scheduleFullscreenRedraw(activeNativeFullscreenElement() || fallbackFullscreenCard);
  });

  function activeNativeFullscreenElement(){
    return document.fullscreenElement || document.webkitFullscreenElement || document.msFullscreenElement || null;
  }

  async function tryEnterNativeFullscreen(card){
    if (!card) return false;
    const request = card.requestFullscreen || card.webkitRequestFullscreen || card.msRequestFullscreen;
    if (!request) return false;
    try {
      const result = request.call(card);
      if (result && typeof result.then === "function") {
        await result;
      }
      return true;
    } catch (err) {
      console.warn("Failed to enter fullscreen", err);
      return false;
    }
  }

  async function exitNativeFullscreenIfActive(){
    const active = activeNativeFullscreenElement();
    if (!active) return false;
    const exit = document.exitFullscreen || document.webkitExitFullscreen || document.msExitFullscreen;
    if (!exit) return false;
    try {
      const result = exit.call(document);
      if (result && typeof result.then === "function") {
        await result;
      }
      return true;
    } catch (err) {
      console.warn("Failed to exit fullscreen", err);
      return false;
    }
  }

  function deactivateFallbackFullscreen(card=null){
    const target = card || fallbackFullscreenCard;
    if (!target) return;
    
    // Remove fullscreen classes and data attributes
    target.classList.remove("fullscreen-fallback");
    scheduleFullscreenRedraw(target);
    if (target.dataset) delete target.dataset.fullscreenFallback;
    
    // Clear the global reference if this was the tracked card
    if (target === fallbackFullscreenCard) {
      fallbackFullscreenCard = null;
    }
    
    // Remove body class if no fallback fullscreen cards remain
    if (!document.querySelector(".card.fullscreen-fallback")){
      document.body.classList.remove("has-fullscreen-fallback");
      updateScreenAwake();
    }
  }

  let boardReturn = null;
  function captureBoardPosition(card, control) {
    if (!card) return;
    boardReturn = { id: card.dataset.id, part: card.dataset.proPart, control,
      offset: card.getBoundingClientRect().top, scroll: window.scrollY };
  }
  function returnToBoard() {
    if (!boardReturn || editor.open || activeNativeFullscreenElement() || fallbackFullscreenCard) return;
    const position = boardReturn;
    boardReturn = null;
    requestAnimationFrame(() => {
      if (editor.open || activeNativeFullscreenElement() || fallbackFullscreenCard) return;
      const card = [...grid.querySelectorAll(".card")].find(item => item.dataset.id === position.id
        && item.dataset.proPart === position.part);
      const y = card ? window.scrollY + card.getBoundingClientRect().top - position.offset : position.scroll;
      window.scrollTo({ top: y, behavior: "instant" });
      card?.querySelector(`[data-act="${position.control}"]`)?.focus({ preventScroll: true });
    });
  }

  function activateFallbackFullscreen(card){
    if (!card) return;
    if (fallbackFullscreenCard && fallbackFullscreenCard !== card){
      deactivateFallbackFullscreen(fallbackFullscreenCard);
    }
    fallbackFullscreenCard = card;
    card.classList.add("fullscreen-fallback");
    if (card.dataset) card.dataset.fullscreenFallback = "1";
    document.body.classList.add("has-fullscreen-fallback");
    updateScreenAwake();
    scheduleFullscreenRedraw(card);
  }

  function handleEscapeForFallback(ev){
    if (ev.key === "Escape" && fallbackFullscreenCard) {
      deactivateFallbackFullscreen();
      returnToBoard();
    }
  }

  document.addEventListener("keydown", handleEscapeForFallback);

  const settingsBtn = $("#settingsBtn");
  const settingsDialog = $("#settingsDialog");
  const settingsSignedOut = $("#settingsSignedOut");
  const settingsSignedIn = $("#settingsSignedIn");
  const settingsLoginBtn = $("#settingsLoginBtn");
  const settingsSignupBtn = $("#settingsSignupBtn");
  const settingsLogoutBtn = $("#settingsLogoutBtn");
  const settingsSyncBtn = $("#settingsSyncBtn");
  const settingsUserEmail = $("#settingsUserEmail");
  const settingsRoleDisplay = $("#settingsRoleDisplay");
  const authDialog = $("#authDialog");
  const settingsDefaultsSection = $("#settingsDefaultsSection");
  const settingsDefaultStyle = $("#settingsDefaultStyle");
  const settingsDefaultUnits = $("#settingsDefaultUnits");
  const settingsAutoUnitsMode = $("#settingsAutoUnitsMode");
  const settingsCustomFormatRow = $("#settingsCustomFormatRow");
  const settingsCustomFormat = $("#settingsCustomFormat");
  const settingsPercentHover = $("#settingsPercentHover");
  const settingsDefaultsSaveBtn = $("#settingsDefaultsSaveBtn");
  const settingsSaveAnimation = $("#settingsSaveAnimation");
  const settingsAutoDelete = $("#settingsAutoDelete");
  const settingsDefaultsStatus = $("#settingsDefaultsStatus");
  const settingsLoopsSection = $("#settingsLoopsSection");
  const settingsLoopsToggle = $("#settingsLoopsToggle");
  const shortTermDialog = $("#shortTermLoopDialog");
  const shortTermEventsList = $("#shortTermEventsList");
  const shortTermEventsEmpty = $("#shortTermEventsEmpty");
  const addShortTermWeeklyBtn = $("#addShortTermWeeklyBtn");
  const addShortTermSingleBtn = $("#addShortTermSingleBtn");
  const saveShortTermEventsBtn = $("#saveShortTermEventsBtn");

  function resetAuthDialogState() {
    const submitBtn = $("#authSubmitBtn");
    if (!submitBtn) return;
    submitBtn.disabled = false;
    const title = $("#authTitle");
    const currentModeIsSignUp = title && title.textContent === "Sign Up";
    submitBtn.textContent = currentModeIsSignUp ? "Create Account" : "Log In";
  }

  function closeAuthDialog() {
    if (!authDialog) return;
    if (typeof authDialog.close === "function") {
      try {
        authDialog.close();
        return;
      } catch (err) {
        // Fall through to the attribute removal fallback below.
      }
    }
    authDialog.removeAttribute("open");
    authDialog.dispatchEvent(new Event("close"));
  }

  const f = {
    name: $("#f_name"), mode: $("#f_mode"), when: $("#f_when"),
    days: $("#f_days"), hours: $("#f_hours"), minutes: $("#f_minutes"), seconds: $("#f_seconds"),
    style: $("#f_style"), color: $("#f_color"), color2: $("#f_color2"), units: $("#f_units"),
    format: $("#f_format"), ring_thickness: $("#f_ring_thickness"),
    ease: $("#f_ease"), tick: $("#f_tick"), ms: $("#f_ms"),
    mb_bars: $("#f_mb_bars"), mb_ticks: $("#f_mb_ticks"), letters_n: $("#f_letters_n"), lettersPreview: $("#lettersPreview"), lettersSubanimation: $("#f_lettersSubanimation"),
    trList: $("#trList"), addPctBtn: $("#addPctBtn"), addTimeBtn: $("#addTimeBtn"), addIntBtn: $("#addIntBtn"),
    doneSound: $("#f_doneSound"), doneTts: $("#f_doneTts"),
    startWhen: $("#f_startWhen"),
    startPct: $("#f_startPct"),
    smartMethod: $("#f_smartMethod"), smartUrl: $("#f_smartUrl"),
    loopDetails: $("#loopingSection"),
    loopEnabled: $("#f_loopEnabled"),
    loopInterval: $("#f_loopInterval"),
    loopUnit: $("#f_loopUnit"),
    loopWeeklyControls: $("#loopingWeeklyControls"),
    loopWeeklyDays: $("#f_loopWeeklyDays"),
    loopWeekStartRow: $("#loopWeekStartRow"),
    loopWeekStartOffset: $("#f_loopWeekStartOffset"),
    loopMonthlyMode: $("#f_loopMonthlyMode"),
    loopMonthlyDay: $("#f_loopMonthlyDay"),
    loopMonthlyOrdinal: $("#f_loopMonthlyOrdinal"),
    loopMonthlyWeekday: $("#f_loopMonthlyWeekday"),
    loopDatetimeFields: $("#loopingDatetimeFields"),
    loopMonthlyControls: $("#loopingMonthlyControls"),
    loopDurationNote: $("#loopingDurationNote"),
    loopMonthlyDayRow: $("#loopMonthlyDayRow"),
    loopMonthlyOrdinalRow: $("#loopMonthlyOrdinalRow"),
    loopAlignRow: $("#loopingAlignRow"),
    loopStartBehavior: $("#f_loopStartBehavior"),
    loopStartDay: $("#f_loopStartDay"),
    loopStartTime: $("#f_loopStartTime"),
    loopShortTermSummary: $("#loopShortTermSummary"),
    loopShortTermSummaryText: $("#loopShortTermSummaryText"),
    loopShortTermEditBtn: $("#loopShortTermEditBtn"),
  };
  const customFormatRow = $("#customFormatRow");

  f.style?.addEventListener("change", updateStyleUI);

  let timers = [];
  let templates = [];
  let editId = null;
  let editorTimerSignature;
  let editorSourceTemplate = null;
  let editingTemplate = false;


  const KEY_TIMERS = "hyperTimer_v6_timers";
  const KEY_USER = "hyperTimer_v6_user";
  const TPL = "hyperTimer_templates_v1";
  const PRO_SPLIT_STYLES = ["multibar", "letters", "color"];
  const PRO_SPLIT_LABELS = {
    multibar: "Stack",
    letters: "Letters",
    color: "Color"
  };
  const ROLE_STANDARD = "Standard";
  const ROLE_CANONICAL = {
    owner: "Owner",
    "beta tester": "Beta Tester",
    "special access": "Special Access",
    standard: ROLE_STANDARD
  };
  const FULLSCREEN_PAIR_ROLES = new Set(["beta tester", "special access", "owner"]);
  const ADVANCED_SETTINGS_ROLES = new Set(["standard", "special access", "beta tester", "owner"]);
  const LOOP_FEATURE_ROLES = new Set(["standard", "special access", "beta tester", "owner"]);
  const WHEEL_ROLES = new Set(["beta tester", "owner"]);
  const LOOP_INTERVAL_UNITS = new Set(["day", "week", "month", "year", "shortterm"]);
  const SHORT_TERM_TYPES = new Set(["weekly", "single"]);
  const MONTHLY_MODES = new Set(["day", "weekday"]);
  const MONTHLY_ORDINALS = ["first", "second", "third", "fourth", "last"];
  const MONTHLY_ORDINAL_INDEX = { first: 0, second: 1, third: 2, fourth: 3, last: -1 };
  const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const DEFAULT_LOOP_CONFIG = {
    enabled: false,
    interval: 1,
    unit: "day",
    weeklyDays: [],
    weekStartOffset: 0,
    weekAnchorMs: null,
    monthlyMode: "day",
    monthlyDay: 1,
    monthlyOrdinal: "first",
    monthlyWeekday: 0,
    alignStartToEnd: false,
    events: []
  };
  const DEFAULT_PREFERENCES = {
    defaultStyle: "bar",
    defaultUnits: "auto",
    autoDisplayMode: "Standard",
    defaultCustomFormat: "{HH}:{mm}:{ss}",
    autoDeleteOnFinish: false,
    loopsEnabled: true,
    percentHoverEnabled: false,
    wheelOddsDefault: "smooth",
    wheelOddsOverrides: false,
    saveAnimationBehavior: "ask"
  };
  const KEY_PREFERENCE_STORE = "hyperTimer_v7_prefStore";
  const KNOWN_ANIMATION_STYLES = ["none", "bar", "ring", "pie", "multibar", "letters", "color", "pro"];
  const KNOWN_UNIT_CHOICES = ["auto", "autopct", "d", "dhm", "hms", "ms", "s", "custom"];
  const KNOWN_AUTO_MODES = ["Standard", "Verbose"];
  let userPreferences = { ...DEFAULT_PREFERENCES };
  let cloudAccountMissing = false;
  let lastPreferenceStatus = { message: "", tone: "neutral" };
  let persistedPreferenceStatus = { message: "", tone: "neutral" };
  let isUpdatingPreferenceUI = false;
  let shortTermEventsDraft = [];
  let shortTermDialogEvents = [];
  let suppressLoopUnitChange = false;

  function normalizeRole(role) {
    if (typeof role === "string") {
      const trimmed = role.trim();
      if (trimmed) {
        const canonical = ROLE_CANONICAL[trimmed.toLowerCase()];
        return canonical || trimmed;
      }
    }
    return ROLE_STANDARD;
  }

  function extractRoleFromRecord(record) {
    if (!record || typeof record !== "object") return ROLE_STANDARD;
    const rawRole = record.Role ?? record.role;
    return normalizeRole(rawRole);
  }

  function getCurrentRole() {
    return currentUser ? extractRoleFromRecord(currentUser) : ROLE_STANDARD;
  }

  let wheelClient;
  let wheelEditor;
  let wheelLoading;
  let wheelPreparation;
  const loadWheelClient = () => import("./wheel/client.mjs?v=37");
  function canUseWheel() {
    return !!currentUser;
  }

  function canUseMarble() {
    return getCurrentRole().toLowerCase() === "owner";
  }

  function canUseChanceTimer(timer) {
    return canUseWheel() && (!timer.wheel?.marble || canUseMarble());
  }

  async function prepareWheelEditor(timer) {
    wheelLoading ??= loadWheelClient().then(client => {
      wheelClient = client;
      wheelEditor = client.setupEditor();
    }).catch(error => {
      wheelLoading = null;
      throw error;
    });
    await wheelLoading;
    if (editor.open && f.style.value === "wheel" && canUseWheel()) {
      wheelEditor.open(timer, currentUser.id, editId ? null : editorSourceTemplate?.wheel, editingTemplate,
        WHEEL_ROLES.has(getCurrentRole().toLowerCase()), editingTemplate && !editorSourceTemplate?.wheel, canUseMarble());
      if (!editId) loadOptionalTemplateFields(editorSourceTemplate, { wheelOnly: true });
    }
  }


  function canPairFullscreenTimers() {
    return FULLSCREEN_PAIR_ROLES.has(getCurrentRole().toLowerCase());
  }

  function userCanAccessLoopsFeature() {
    const role = getCurrentRole().toLowerCase();
    return LOOP_FEATURE_ROLES.has(role);
  }

  function isLoopsFeatureEnabled() {
    return userCanAccessLoopsFeature() && !!userPreferences.loopsEnabled;
  }

  function userCanAccessDefaultSettings() {
    return ADVANCED_SETTINGS_ROLES.has(getCurrentRole().toLowerCase());
  }

  function sanitizeStylePreference(style) {
    if (typeof style === "string") {
      const normalized = style.trim().toLowerCase();
      const match = KNOWN_ANIMATION_STYLES.find(opt => opt.toLowerCase() === normalized);
      if (match) return match;
    }
    return DEFAULT_PREFERENCES.defaultStyle;
  }

  function sanitizeUnitsPreference(units) {
    if (typeof units === "string") {
      const normalized = units.trim().toLowerCase();
      const match = KNOWN_UNIT_CHOICES.find(opt => opt.toLowerCase() === normalized);
      if (match) return match;
    }
    return DEFAULT_PREFERENCES.defaultUnits;
  }

  function sanitizeAutoDisplayMode(mode) {
    if (typeof mode === "string") {
      const normalized = mode.trim().toLowerCase();
      const match = KNOWN_AUTO_MODES.find(opt => opt.toLowerCase() === normalized);
      if (match) return match;
    }
    return DEFAULT_PREFERENCES.autoDisplayMode;
  }

  function sanitizeCustomFormat(format) {
    if (typeof format === "string") {
      const trimmed = format.trim();
      if (trimmed) {
        return trimmed;
      }
    }
    return DEFAULT_PREFERENCES.defaultCustomFormat;
  }

  function sanitizeBoolean(value) {
    if (typeof value === "string") {
      const normalized = value.trim().toLowerCase();
      return normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on";
    }
    return value === true || value === 1;
  }

  function toLocalDateInputValue(date) {
    const yyyy = date.getFullYear();
    const mm = pad2(date.getMonth() + 1);
    const dd = pad2(date.getDate());
    return `${yyyy}-${mm}-${dd}`;
  }

  function parseTimeOfDay(raw) {
    if (raw && typeof raw === "object") {
      const hour = Number(raw.hour ?? raw.h ?? raw.hours);
      const minute = Number(raw.minute ?? raw.min ?? raw.minutes ?? raw.m);
      if (Number.isFinite(hour) && Number.isFinite(minute)) {
        return { hour: clamp(Math.round(hour), 0, 23), minute: clamp(Math.round(minute), 0, 59) };
      }
    }
    if (typeof raw === "number" && Number.isFinite(raw)) {
      const hour = clamp(Math.floor(raw), 0, 23);
      const minute = clamp(Math.round((raw - Math.floor(raw)) * 60), 0, 59);
      return { hour, minute };
    }
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const colon = trimmed.match(/^(\d{1,2})(?::(\d{1,2}))?$/);
      if (colon) {
        const hour = clamp(Number(colon[1]), 0, 23);
        const minute = clamp(Number(colon[2] ?? "0"), 0, 59);
        return { hour, minute };
      }
      const compact = trimmed.match(/^(\d{1,2})(\d{2})$/);
      if (compact) {
        const hour = clamp(Number(compact[1]), 0, 23);
        const minute = clamp(Number(compact[2]), 0, 59);
        return { hour, minute };
      }
    }
    return null;
  }

  function formatTimeOfDay(hour, minute) {
    const h = clamp(Number.isFinite(hour) ? Math.round(hour) : 0, 0, 23);
    const m = clamp(Number.isFinite(minute) ? Math.round(minute) : 0, 0, 59);
    return `${pad2(h)}:${pad2(m)}`;
  }

  function cloneShortTermEvents(list = []) {
    return Array.isArray(list)
      ? list.map(ev => {
          const clone = { ...ev };
          if (Array.isArray(ev.weekdays)) {
            clone.weekdays = [...ev.weekdays];
          }
          return clone;
        })
      : [];
  }

  function combineDateAndTime(dateStr, hour, minute) {
    if (typeof dateStr !== "string" || !dateStr) return null;
    const match = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return null;
    const [_, y, m, d] = match;
    const dt = new Date(Number(y), Number(m) - 1, Number(d), clamp(Math.round(hour ?? 0), 0, 23), clamp(Math.round(minute ?? 0), 0, 59), 0, 0);
    return dt.getTime();
  }

  function sanitizeShortTermEvent(raw, referenceMs = null) {
    if (!raw || typeof raw !== "object") return null;
    const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : uid("ste_");
    let label = typeof raw.label === "string" ? raw.label.trim() : "";
    if (!label && typeof raw.name === "string") label = raw.name.trim();
    if (!label) label = "Event";
    let typeRaw = typeof raw.type === "string" ? raw.type.trim().toLowerCase() : "";
    if (!SHORT_TERM_TYPES.has(typeRaw)) {
      const repeatRaw = typeof raw.repeat === "string" ? raw.repeat.trim().toLowerCase() : "";
      if (["once", "single", "one-time", "onetime"].includes(repeatRaw)) {
        typeRaw = "single";
      } else if (repeatRaw === "weekly") {
        typeRaw = "weekly";
      } else if (sanitizeBoolean(raw.repeatWeekly)) {
        typeRaw = "weekly";
      }
    }
    const inferredType = SHORT_TERM_TYPES.has(typeRaw)
      ? typeRaw
      : ((raw.date || raw.timestamp || raw.when || raw.datetime) ? "single" : "weekly");
    if (inferredType === "single") {
      let timestamp = parseTimestamp(raw.timestamp ?? raw.when ?? raw.datetime ?? raw.date ?? null);
      let dateValue = typeof raw.date === "string" ? raw.date.trim() : "";
      let timeValue = parseTimeOfDay(raw.time ?? raw.timeOfDay ?? { hour: raw.hour, minute: raw.minute });
      if (!Number.isFinite(timestamp) || timestamp <= 0) {
        if (dateValue) {
          const combined = combineDateAndTime(dateValue, timeValue?.hour ?? null, timeValue?.minute ?? null);
          if (Number.isFinite(combined)) {
            timestamp = combined;
          }
        }
      }
      if ((!Number.isFinite(timestamp) || timestamp <= 0) && timeValue) {
        const base = Number.isFinite(referenceMs) ? new Date(referenceMs) : new Date();
        base.setSeconds(0, 0);
        base.setHours(timeValue.hour, timeValue.minute, 0, 0);
        if (base.getTime() <= now()) {
          base.setDate(base.getDate() + 1);
        }
        timestamp = base.getTime();
        dateValue = toLocalDateInputValue(base);
      }
      if (!Number.isFinite(timestamp)) {
        return null;
      }
      const dt = new Date(timestamp);
      const fallbackTime = timeValue || { hour: dt.getHours(), minute: dt.getMinutes() };
      return {
        id,
        label,
        type: "single",
        date: dateValue || toLocalDateInputValue(dt),
        hour: clamp(Math.round(fallbackTime.hour ?? dt.getHours()), 0, 23),
        minute: clamp(Math.round(fallbackTime.minute ?? dt.getMinutes()), 0, 59),
        timestamp
      };
    }
    const candidateWeekdays = [];
    const addWeekdayCandidate = value => {
      if (value == null) return;
      if (Array.isArray(value)) {
        value.forEach(addWeekdayCandidate);
        return;
      }
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (!trimmed) return;
        if (/^-?\d+$/.test(trimmed)) {
          addWeekdayCandidate(Number(trimmed));
          return;
        }
        trimmed.split(/[^0-9-]+/).forEach(part => addWeekdayCandidate(part));
        return;
      }
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) return;
      candidateWeekdays.push(numeric);
    };
    addWeekdayCandidate(raw.weekdays);
    addWeekdayCandidate(raw.days);
    addWeekdayCandidate(raw.weekday);
    addWeekdayCandidate(raw.day);
    addWeekdayCandidate(raw.dayOfWeek);
    addWeekdayCandidate(raw.dow);
    if (!candidateWeekdays.length) {
      let inferred = Number(raw.weekday ?? raw.day ?? raw.dayOfWeek ?? raw.dow);
      if (!Number.isFinite(inferred)) {
        const ts = parseTimestamp(raw.timestamp ?? raw.when ?? raw.datetime ?? null);
        if (Number.isFinite(ts)) {
          inferred = new Date(ts).getDay();
        }
      }
      if (!Number.isFinite(inferred)) {
        if (Number.isFinite(referenceMs)) {
          inferred = new Date(referenceMs).getDay();
        } else {
          inferred = new Date().getDay();
        }
      }
      candidateWeekdays.push(inferred);
    }
    const normalizedWeekdays = Array.from(new Set(candidateWeekdays.map(value => clamp(Math.round(value), 0, 6)))).sort((a, b) => a - b);
    const weekdays = normalizedWeekdays.length ? normalizedWeekdays : [new Date().getDay()];
    let timeValue = parseTimeOfDay(raw.time ?? raw.timeOfDay ?? { hour: raw.hour, minute: raw.minute });
    if (!timeValue) {
      const ts = parseTimestamp(raw.timestamp ?? raw.when ?? raw.datetime ?? null);
      if (Number.isFinite(ts)) {
        const dt = new Date(ts);
        timeValue = { hour: dt.getHours(), minute: dt.getMinutes() };
      }
    }
    if (!timeValue) {
      const ref = Number.isFinite(referenceMs) ? new Date(referenceMs) : new Date();
      timeValue = { hour: ref.getHours(), minute: ref.getMinutes() };
    }
    const hour = clamp(Math.round(timeValue.hour ?? 0), 0, 23);
    const minute = clamp(Math.round(timeValue.minute ?? 0), 0, 59);
    const parseIntervalCandidate = value => {
      const numeric = Number(value);
      if (Number.isFinite(numeric)) return numeric;
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (!trimmed) return NaN;
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed)) return parsed;
      }
      return NaN;
    };
    let intervalCandidate = parseIntervalCandidate(raw.intervalWeeks);
    if (!Number.isFinite(intervalCandidate)) intervalCandidate = parseIntervalCandidate(raw.intervalEveryWeeks);
    if (!Number.isFinite(intervalCandidate)) intervalCandidate = parseIntervalCandidate(raw.interval);
    if (!Number.isFinite(intervalCandidate)) intervalCandidate = parseIntervalCandidate(raw.everyWeeks);
    if (!Number.isFinite(intervalCandidate)) intervalCandidate = parseIntervalCandidate(raw.weeks);
    if (!Number.isFinite(intervalCandidate)) intervalCandidate = parseIntervalCandidate(raw.frequency);
    let intervalWeeks = Math.max(1, Number.isFinite(intervalCandidate) ? Math.floor(intervalCandidate) : 1);
    if (!Number.isFinite(intervalWeeks) || intervalWeeks < 1) intervalWeeks = 1;
    let anchorWeekStart = normalizeWeekStartTimestamp(
      raw.anchorWeekStart ?? raw.anchorWeek ?? raw.anchorTimestamp ?? raw.anchor ?? raw.startWeek ?? raw.firstWeek ?? raw.referenceWeek
    );
    if (!Number.isFinite(anchorWeekStart)) {
      const ts = parseFlexibleTimestamp(raw.timestamp ?? raw.when ?? raw.datetime ?? null);
      if (Number.isFinite(ts)) {
        anchorWeekStart = normalizeWeekStartTimestamp(ts);
      }
    }
    if (!Number.isFinite(anchorWeekStart)) {
      const ref = Number.isFinite(referenceMs) ? referenceMs : now();
      const base = new Date(ref);
      base.setSeconds(0, 0);
      base.setHours(hour, minute, 0, 0);
      if (base.getTime() < ref) {
        base.setDate(base.getDate() + 1);
      }
      const weekdaySet = new Set(weekdays);
      let nextCandidate = null;
      for (let i = 0; i < 14; i++) {
        const probe = new Date(base);
        probe.setDate(base.getDate() + i);
        if (weekdaySet.has(probe.getDay())) {
          nextCandidate = probe;
          break;
        }
      }
      if (!nextCandidate) nextCandidate = base;
      anchorWeekStart = normalizeWeekStartTimestamp(nextCandidate.getTime());
    }
    if (!Number.isFinite(anchorWeekStart)) {
      anchorWeekStart = normalizeWeekStartTimestamp(now());
    }
    return {
      id,
      label,
      type: "weekly",
      weekdays,
      weekday: weekdays[0],
      hour,
      minute,
      intervalWeeks,
      anchorWeekStart
    };
  }

  function sanitizeShortTermEvents(source, referenceMs = null) {
    const list = Array.isArray(source) ? source : (source && typeof source === "object" && Array.isArray(source.events) ? source.events : []);
    const sanitized = [];
    const seen = new Set();
    for (const entry of list) {
      const event = sanitizeShortTermEvent(entry, referenceMs);
      if (!event) continue;
      let id = event.id;
      while (seen.has(id)) {
        id = uid("ste_");
      }
      if (id !== event.id) event.id = id;
      seen.add(id);
      sanitized.push(event);
    }
    return sanitized;
  }

  function nextOccurrenceForEvent(event, afterMs = null) {
    if (!event || typeof event !== "object") return null;
    const reference = Number.isFinite(afterMs) ? afterMs : now();
    if (event.type === "single") {
      const ts = Number(event.timestamp ?? combineDateAndTime(event.date, event.hour, event.minute));
      if (!Number.isFinite(ts)) return null;
      return ts >= reference ? ts : null;
    }
    if (event.type === "weekly") {
      const base = new Date(reference);
      base.setSeconds(0, 0);
      const hour = clamp(Math.round(event.hour ?? 0), 0, 23);
      const minute = clamp(Math.round(event.minute ?? 0), 0, 59);
      const intervalWeeks = Math.max(1, Math.floor(Number(event.intervalWeeks ?? 1)) || 1);
      let anchorWeekStart = Number(event.anchorWeekStart);
      if (Number.isFinite(anchorWeekStart)) {
        anchorWeekStart = normalizeWeekStartTimestamp(anchorWeekStart);
      } else {
        anchorWeekStart = NaN;
      }
      let candidates = Array.isArray(event.weekdays) ? event.weekdays.map(day => Number(day)) : [];
      candidates = candidates.filter(Number.isFinite).map(day => clamp(Math.round(day), 0, 6));
      if (!candidates.length) {
        const fallback = Number(event.weekday);
        candidates = [Number.isFinite(fallback) ? clamp(Math.round(fallback), 0, 6) : base.getDay()];
      }
      const unique = Array.from(new Set(candidates));
      let best = null;
      for (const weekday of unique) {
        const candidate = new Date(base);
        candidate.setHours(hour, minute, 0, 0);
        const baseDay = candidate.getDay();
        let offset = (weekday - baseDay + 7) % 7;
        if (offset === 0 && candidate.getTime() <= reference) {
          offset = 7;
        }
        candidate.setDate(candidate.getDate() + offset);
        let guard = 0;
        while (guard < 128) {
          let candidateTime = candidate.getTime();
          if (!Number.isFinite(candidateTime)) break;
          if (candidateTime <= reference) {
            candidate.setDate(candidate.getDate() + 7);
            guard++;
            continue;
          }
          if (intervalWeeks > 1) {
            const weekStart = normalizeWeekStartTimestamp(candidateTime);
            if (!Number.isFinite(weekStart)) break;
            let anchor = anchorWeekStart;
            if (!Number.isFinite(anchor)) {
              anchor = weekStart;
            }
            if (weekStart < anchor) {
              const diff = Math.ceil((anchor - weekStart) / WEEK_MS);
              candidate.setDate(candidate.getDate() + diff * 7);
              guard++;
              continue;
            }
            const diffWeeks = Math.round((weekStart - anchor) / WEEK_MS);
            if (diffWeeks % intervalWeeks !== 0) {
              const weeksToAdd = intervalWeeks - (diffWeeks % intervalWeeks);
              candidate.setDate(candidate.getDate() + weeksToAdd * 7);
              guard++;
              continue;
            }
          }
          candidateTime = candidate.getTime();
          if (!best || candidateTime < best) {
            best = candidateTime;
          }
          break;
        }
      }
      return best;
    }
    return null;
  }

  function findNextShortTermOccurrence(events, afterMs = null) {
    const list = Array.isArray(events) ? events : [];
    const reference = Number.isFinite(afterMs) ? afterMs : now();
    let best = null;
    for (const event of list) {
      const ts = nextOccurrenceForEvent(event, reference);
      if (!Number.isFinite(ts)) continue;
      if (!best || ts < best.timestamp || (ts === best.timestamp && (event.label || "") < (best.event.label || ""))) {
        best = { event, timestamp: ts };
      }
    }
    return best;
  }

  function describeShortTermOccurrence(event, timestamp) {
    if (!Number.isFinite(timestamp)) return "";
    const dt = new Date(timestamp);
    const weekday = WEEKDAY_NAMES[dt.getDay()] || "";
    const timeLabel = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(dt);
    if (event && event.type === "single") {
      const dateLabel = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(dt);
      return `${weekday}, ${dateLabel} • ${timeLabel}`;
    }
    return `${weekday} • ${timeLabel}`;
  }

  function sanitizeLoopConfig(rawConfig, mode, referenceMs = null) {
    const base = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
    const supported = mode === "duration" || mode === "datetime";
    const refDate = Number.isFinite(referenceMs) ? new Date(referenceMs) : null;
    const refDay = refDate ? refDate.getDate() : 1;
    const refWeekday = refDate ? refDate.getDay() : 0;
    const enabled = supported && sanitizeBoolean(base.enabled);
    const intervalRaw = Number(base.interval);
    const interval = Math.max(1, Number.isFinite(intervalRaw) ? Math.floor(intervalRaw) : 1);
    const unitRaw = typeof base.unit === "string" ? base.unit.trim().toLowerCase() : "";
    const unit = LOOP_INTERVAL_UNITS.has(unitRaw) ? unitRaw : "day";
    const weeklyCandidates = [];
    if (Array.isArray(base.weeklyDays)) {
      weeklyCandidates.push(...base.weeklyDays);
    } else if (typeof base.weeklyDays === "string") {
      weeklyCandidates.push(...base.weeklyDays.split(/[^0-9-]+/));
    } else if (base.weeklyDays != null) {
      weeklyCandidates.push(base.weeklyDays);
    }
    if (weeklyCandidates.length === 0 && base.weeklyDay != null) {
      weeklyCandidates.push(base.weeklyDay);
    }
    const weeklyDaysSet = new Set();
    for (const entry of weeklyCandidates) {
      if (typeof entry === "string" && entry.trim() === "") continue;
      const numeric = Number(entry);
      if (!Number.isFinite(numeric)) continue;
      const clamped = clamp(Math.round(numeric), 0, 6);
      weeklyDaysSet.add(clamped);
    }
    let weeklyDays = Array.from(weeklyDaysSet).sort((a, b) => a - b);
    if (!weeklyDays.length) {
      weeklyDays = [clamp(refWeekday, 0, 6)];
    }
    let weekAnchorMs = normalizeWeekStartTimestamp(
      base.weekAnchorMs ?? base.weekAnchor ?? base.weeklyAnchor
    );
    if (!Number.isFinite(weekAnchorMs) && Number.isFinite(referenceMs)) {
      weekAnchorMs = normalizeWeekStartTimestamp(referenceMs);
    }
    const offsetCandidates = [
      base.weekStartOffset,
      base.weekOffset,
      base.weeklyOffset
    ];
    let weekStartOffsetRaw = 0;
    for (const candidate of offsetCandidates) {
      const numeric = Number(candidate);
      if (Number.isFinite(numeric)) {
        weekStartOffsetRaw = numeric;
        break;
      }
    }
    let weekStartOffset = Math.floor(weekStartOffsetRaw);
    const intervalModulo = Math.max(1, interval);
    weekStartOffset = ((weekStartOffset % intervalModulo) + intervalModulo) % intervalModulo;
    const monthlyModeRaw = typeof base.monthlyMode === "string" ? base.monthlyMode.trim().toLowerCase() : "";
    const monthlyMode = MONTHLY_MODES.has(monthlyModeRaw) ? monthlyModeRaw : "day";
    let monthlyDayRaw = Number(base.monthlyDay);
    if (!Number.isFinite(monthlyDayRaw)) monthlyDayRaw = refDay;
    const monthlyDay = clamp(Math.round(monthlyDayRaw), 1, 31);
    const monthlyOrdinalRaw = typeof base.monthlyOrdinal === "string" ? base.monthlyOrdinal.trim().toLowerCase() : "";
    const monthlyOrdinal = MONTHLY_ORDINALS.includes(monthlyOrdinalRaw) ? monthlyOrdinalRaw : "first";
    let weekdayRaw = Number(base.monthlyWeekday);
    if (!Number.isFinite(weekdayRaw)) weekdayRaw = refWeekday;
    const monthlyWeekday = clamp(Math.round(weekdayRaw), 0, 6);
    const alignStartToEnd = mode === "datetime" && unit !== "shortterm" && sanitizeBoolean(base.alignStartToEnd);
    const events = unit === "shortterm"
      ? sanitizeShortTermEvents(base.events ?? base.schedule ?? base.shortTermEvents ?? [], referenceMs)
      : [];
    const finalEnabled = enabled && (unit !== "shortterm" || events.length > 0);
    return {
      ...DEFAULT_LOOP_CONFIG,
      enabled: finalEnabled,
      interval,
      unit,
      weeklyDays,
      weekStartOffset,
      weekAnchorMs: Number.isFinite(weekAnchorMs) ? weekAnchorMs : null,
      monthlyMode,
      monthlyDay,
      monthlyOrdinal,
      monthlyWeekday,
      alignStartToEnd,
      startBehavior: ["restart", "previousEnd", "sameDuration", "custom"].includes(base.startBehavior)
        ? base.startBehavior : (alignStartToEnd ? "previousEnd" : "restart"),
      startDayOffset: Number(base.startDayOffset) === -1 ? -1 : 0,
      startTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(base.startTime) ? base.startTime : "08:00",
      startWeekdays: Array.from({length:7}, (_, day) => {
        const value = base.startWeekdays?.[day];
        return /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : "";
      }),
      events
    };
  }

  const FULLSCREEN_CONTROLS = [
    ["pause", "Pause / Resume"], ["duplicate", "Copy timer"],
    ["prestige", "Prestige"], ["tplsave", "Save template"],
    ["edit", "Edit"], ["delete", "Delete"]
  ];

  function sanitizeFullscreenControls(value) {
    return FULLSCREEN_CONTROLS.map(([key]) => key).filter(key => Array.isArray(value) && value.includes(key));
  }

  function effectiveFullscreenControls(timer) {
    return sanitizeFullscreenControls(Array.isArray(timer.fullscreenControls)
      ? timer.fullscreenControls : userPreferences.fullscreenControls);
  }

  function fillFullscreenControls(container, selected) {
    container.replaceChildren();
    for (const [key, title] of FULLSCREEN_CONTROLS) {
      const label = document.createElement("label");
      label.className = "fullscreen-control-option";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = key;
      input.checked = selected.includes(key);
      const text = document.createElement("span");
      text.textContent = title;
      label.append(input, text);
      container.append(label);
    }
  }

  function readFullscreenControls(container) {
    return Array.from(container.querySelectorAll("input:checked"), input => input.value);
  }

  function refreshFullscreenControls() {
    const container = $("#settingsFullscreenControls");
    fillFullscreenControls(container, sanitizeFullscreenControls(userPreferences.fullscreenControls));
    document.querySelectorAll(".card").forEach(card => {
      const timer = timers.find(timer => timer.id === card.dataset.id);
      if (!timer) return;
      const selected = effectiveFullscreenControls(timer);
      card.querySelectorAll(".actions [data-act]").forEach(button => {
        button.classList.toggle("fullscreen-visible", selected.includes(button.dataset.act));
      });
    });
  }

  const formatPresetPicker = $("#formatPreset");
  const accountFormatPicker = $("#accountFormatPreset");
  const accountFormatUnits = $("#accountFormatUnits");
  const formatPresetName = $("#formatPresetName");
  const CUSTOM_TIMER_FORMAT = "";
  const CURRENT_TIMER_FORMAT = "__current";
  const DEFAULT_FORMAT_PRESETS = [...accountFormatUnits.options].filter(option => option.value !== "custom")
    .map(option => ({ id: option.value, name: option.textContent, units: option.value }));

  function formatPresetList() {
    return userPreferences.formatPresets ?? DEFAULT_FORMAT_PRESETS;
  }

  function renderTimerFormats(selected) {
    formatPresetPicker.replaceChildren(...formatPresetList().map(preset => new Option(preset.name, preset.id)),
      new Option("Custom", CUSTOM_TIMER_FORMAT));
    if (selected === CURRENT_TIMER_FORMAT) {
      formatPresetPicker.prepend(new Option("Current format", CURRENT_TIMER_FORMAT));
    }
    formatPresetPicker.value = selected;
  }

  function loadTimerFormat(format) {
    f.units.value = sanitizeUnitsPreference(format.units);
    f.format.value = resolveFormatForUnits(f.units.value, format.format);
    $("#percentDigits").value = percentageDigits(format.percentDigits);
    const match = formatPresetList().find(preset => preset.units === f.units.value
      && (preset.units !== "custom" || preset.format === f.format.value)
      && (preset.units !== "autopct" || percentageDigits(preset.percentDigits) === percentageDigits(format.percentDigits)));
    renderTimerFormats(match?.id ?? (f.units.value === "custom" ? CUSTOM_TIMER_FORMAT : CURRENT_TIMER_FORMAT));
  }

  formatPresetPicker.onchange = () => {
    const preset = formatPresetList().find(item => item.id === formatPresetPicker.value);
    if (preset) {
      f.units.value = preset.units;
      f.format.value = resolveFormatForUnits(preset.units, preset.format);
      $("#percentDigits").value = percentageDigits(preset.percentDigits);
    } else if (formatPresetPicker.value === CUSTOM_TIMER_FORMAT) {
      f.units.value = "custom";
      f.format.value = resolveCustomFormatValue(f.format.value);
    }
    renderTimerFormats(formatPresetPicker.value);
    updateStyleUI();
    $("#formatSettings").open = f.units.value === "custom" || f.units.value === "autopct";
  };

  function showAccountFormatFields() {
    $("#accountFormatDigitsRow").classList.toggle("invisible", accountFormatUnits.value !== "autopct");
    $("#accountFormatTokensRow").classList.toggle("invisible", accountFormatUnits.value !== "custom");
  }

  function renderAccountFormats(selected = "") {
    const presets = formatPresetList();
    const index = presets.findIndex(preset => preset.id === selected);
    const preset = presets[index];
    accountFormatPicker.replaceChildren(new Option("New preset", ""), ...presets
      .map(item => new Option(item.name, item.id)));
    accountFormatPicker.value = preset?.id ?? "";
    formatPresetName.value = preset?.name ?? "";
    accountFormatUnits.value = preset?.units ?? "custom";
    $("#accountFormatTokens").value = resolveFormatForUnits(accountFormatUnits.value, preset?.format);
    $("#accountFormatDigits").value = percentageDigits(preset?.percentDigits);
    $("#formatPresetUpdate").disabled = $("#formatPresetDelete").disabled = index < 0;
    $("#formatPresetUp").disabled = index < 1;
    $("#formatPresetDown").disabled = index < 0 || index === presets.length - 1;
    showAccountFormatFields();
  }

  accountFormatPicker.onchange = () => renderAccountFormats(accountFormatPicker.value);
  accountFormatUnits.onchange = showAccountFormatFields;

  for (const action of ["Add", "Update", "Delete", "Up", "Down"]) {
    $("#formatPreset" + action).onclick = () => {
      const presets = [...formatPresetList()];
      let selected = accountFormatPicker.value;
      const index = presets.findIndex(preset => preset.id === selected);
      if (action === "Add" || action === "Update") {
        const name = formatPresetName.value.trim();
        if (!name) { formatPresetName.focus(); return; }
        if (action === "Add") selected = uid("fmt_");
        const units = accountFormatUnits.value;
        const preset = { id: selected, name, units,
          format: resolveFormatForUnits(units, $("#accountFormatTokens").value),
          percentDigits: percentageDigits($("#accountFormatDigits").value) };
        if (action === "Add") presets.push(preset);
        else presets[index] = preset;
      } else if (action === "Delete") {
        presets.splice(index, 1);
        selected = "";
      } else {
        const other = index + (action === "Up" ? -1 : 1);
        [presets[index], presets[other]] = [presets[other], presets[index]];
      }
      userPreferences.formatPresets = presets;
      savePreferencesForCurrentUser();
      renderAccountFormats(selected);
      if (currentUser) pushPreferencesToCloud().catch(() => {});
    };
  }

  function sanitizePreferences(prefs) {
    const base = prefs && typeof prefs === "object" ? prefs : {};
    const loopsEnabledRaw = base.loopsEnabled;
    const loopsEnabled = typeof loopsEnabledRaw === "undefined"
      ? DEFAULT_PREFERENCES.loopsEnabled
      : sanitizeBoolean(loopsEnabledRaw);
    const percentHoverEnabledRaw = base.percentHoverEnabled;
    const percentHoverEnabled = typeof percentHoverEnabledRaw === "undefined"
      ? DEFAULT_PREFERENCES.percentHoverEnabled
      : sanitizeBoolean(percentHoverEnabledRaw);
    return {
      formatPresets: Array.isArray(base.formatPresets) ? base.formatPresets
        .filter(preset => preset && typeof preset.id === "string" && typeof preset.name === "string")
        .map(preset => ({ id: preset.id, name: preset.name, units: sanitizeUnitsPreference(preset.units),
          format: sanitizeCustomFormat(preset.format), percentDigits: percentageDigits(preset.percentDigits) })) : undefined,
      defaultStyle: sanitizeStylePreference(base.defaultStyle),
      defaultUnits: sanitizeUnitsPreference(base.defaultUnits),
      autoDisplayMode: sanitizeAutoDisplayMode(base.autoDisplayMode ?? base.autoMode ?? base.autoUnitsMode),
      defaultCustomFormat: sanitizeCustomFormat(base.defaultCustomFormat ?? base.customFormat),
      autoDeleteOnFinish: base.autoDeleteOnFinish === true,
      loopsEnabled,
      fullscreenControls: sanitizeFullscreenControls(base.fullscreenControls),
      fullscreenPlacement: validFullscreenPlacement(base.fullscreenPlacement) || "default",
      fullscreenText: validFullscreenText(base.fullscreenText) || "standard",
      percentHoverEnabled,
      wheelOddsDefault: base.wheelOddsDefault === "instant" ? "instant" : "smooth",
      wheelOddsOverrides: base.wheelOddsOverrides === true,
      saveAnimationBehavior: ["ask", "reset", "continue"].includes(base.saveAnimationBehavior) ? base.saveAnimationBehavior : "ask"
    };
  }

  function gatherLoopConfigFromForm(mode, existingConfig = null, referenceMs = null) {
    const existing = sanitizeLoopConfig(existingConfig, mode, referenceMs);
    const supported = mode === "duration" || mode === "datetime";
    if (!supported) {
      return { ...existing, enabled: false };
    }
    if (!isLoopsFeatureEnabled()) {
      return { ...existing, enabled: false };
    }
    const usingWeeklyUnit = (f.loopUnit ? f.loopUnit.value : existing.unit) === "week";
    let weeklyDays = existing.weeklyDays;
    if (f.loopWeeklyDays && usingWeeklyUnit) {
      const inputs = $$('input[type="checkbox"]', f.loopWeeklyDays);
      weeklyDays = inputs.filter(input => input.checked).map(input => Number(input.value));
    }
    const unitValue = f.loopUnit ? f.loopUnit.value : existing.unit;
    const events = unitValue === "shortterm" ? cloneShortTermEvents(shortTermEventsDraft) : [];
    const reference = mode === "datetime"
      ? (f.when && f.when.value ? parseLocalDateTime(f.when.value) : referenceMs)
      : referenceMs;
    let weekStartOffsetValue = existing.weekStartOffset;
    let weekAnchorMs = existing.weekAnchorMs;
    if (unitValue === "week") {
      const selectedOffset = f.loopWeekStartOffset ? Number(f.loopWeekStartOffset.value) : NaN;
      if (Number.isFinite(selectedOffset)) {
        weekStartOffsetValue = selectedOffset;
      }
      const referenceWeekStart = Number.isFinite(reference) ? normalizeWeekStartTimestamp(reference) : NaN;
      if (Number.isFinite(referenceWeekStart)) {
        weekAnchorMs = referenceWeekStart;
      }
    }
    const raw = {
      enabled: f.loopEnabled ? f.loopEnabled.checked : false,
      interval: f.loopInterval ? f.loopInterval.value : existing.interval,
      unit: unitValue,
      weeklyDays,
      weekStartOffset: weekStartOffsetValue,
      weekAnchorMs,
      monthlyMode: f.loopMonthlyMode ? f.loopMonthlyMode.value : existing.monthlyMode,
      monthlyDay: f.loopMonthlyDay ? f.loopMonthlyDay.value : existing.monthlyDay,
      monthlyOrdinal: f.loopMonthlyOrdinal ? f.loopMonthlyOrdinal.value : existing.monthlyOrdinal,
      monthlyWeekday: f.loopMonthlyWeekday ? f.loopMonthlyWeekday.value : existing.monthlyWeekday,
      alignStartToEnd: f.loopStartBehavior.value === "previousEnd",
      startBehavior: f.loopStartBehavior.value,
      startDayOffset: Number(f.loopStartDay.value),
      startTime: f.loopStartTime.value,
      startWeekdays: $$("[data-loop-start-day]").map(input => input.value),
      events
    };
    return sanitizeLoopConfig(raw, mode, reference);
  }

  function getPreferenceKeyForUser(user = currentUser) {
    if (user && typeof user === "object") {
      if (user.id) return `id:${user.id}`;
      if (user.email) return `email:${String(user.email).toLowerCase()}`;
    }
    return "local";
  }

  function readPreferenceStore() {
    try {
      const raw = localStorage.getItem(KEY_PREFERENCE_STORE);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") return parsed;
    } catch (err) {
      console.warn("Failed to parse preference store", err);
    }
    return {};
  }

  function writePreferenceStore(store) {
    try {
      localStorage.setItem(KEY_PREFERENCE_STORE, JSON.stringify(store));
    } catch (err) {
      console.warn("Failed to persist preference store", err);
    }
  }

  function loadPreferencesForKey(key) {
    const store = readPreferenceStore();
    const entry = store && typeof store === "object" ? store[key] : null;
    if (entry && typeof entry === "object") {
      return sanitizePreferences(entry);
    }
    return { ...DEFAULT_PREFERENCES };
  }

  function savePreferencesForKey(key, prefs) {
    const store = readPreferenceStore();
    store[key] = sanitizePreferences(prefs);
    writePreferenceStore(store);
  }

  function loadPreferencesForCurrentUser() {
    return loadPreferencesForKey(getPreferenceKeyForUser(currentUser));
  }

  function savePreferencesForCurrentUser(prefs = userPreferences) {
    savePreferencesForKey(getPreferenceKeyForUser(currentUser), prefs);
  }

  function renderPreferencesStatus() {
    if (!settingsDefaultsStatus) return;
    const { message, tone } = lastPreferenceStatus;
    settingsDefaultsStatus.textContent = message || "";
    settingsDefaultsStatus.classList.remove("success", "error", "warning");
    if (tone === "success" || tone === "error" || tone === "warning") {
      settingsDefaultsStatus.classList.add(tone);
    }
  }

  function setPreferencesStatus(message, tone = "neutral", { persist = false } = {}) {
    lastPreferenceStatus = { message, tone };
    if (persist) {
      persistedPreferenceStatus = { message, tone };
    }
    renderPreferencesStatus();
  }

  function restorePersistedPreferenceStatus() {
    lastPreferenceStatus = { ...persistedPreferenceStatus };
    renderPreferencesStatus();
  }

  function applyPreferencesToState(prefs, { save = true } = {}) {
    userPreferences = sanitizePreferences(prefs);
    if (!userCanAccessLoopsFeature()) {
      userPreferences.loopsEnabled = false;
    }
    if (save) {
      savePreferencesForCurrentUser(userPreferences);
    }
    updateDefaultSettingsSection();
    updateLoopFeatureToggle();
    updatePercentHoverToggle();
    grid.querySelectorAll(".percent-countdown").forEach(span => {
      const timer = timers.find(item => String(item.id) === span.closest(".card")?.dataset.id);
      if (timer) updatePercentHover(span, timer, userPreferences.percentHoverEnabled);
    });
    refreshFullscreenControls();
    updateLoopingSectionVisibility();
  }

  function gatherSelectOptions(selectEl) {
    if (!selectEl) return [];
    const seen = new Set();
    return Array.from(selectEl.options || []).reduce((acc, option) => {
      const value = option.value;
      if (!value || seen.has(value)) return acc;
      seen.add(value);
      acc.push({ value, label: option.textContent || value });
      return acc;
    }, []);
  }

  function populateDefaultSettingsOptions() {
    if (settingsDefaultStyle && f.style) {
      const styleOptions = gatherSelectOptions(f.style);
      const prev = settingsDefaultStyle.value;
      settingsDefaultStyle.innerHTML = "";
      styleOptions.forEach(opt => {
        const optionEl = document.createElement("option");
        optionEl.value = opt.value;
        optionEl.textContent = opt.label;
        settingsDefaultStyle.appendChild(optionEl);
      });
      if (prev && settingsDefaultStyle.querySelector(`option[value="${prev}"]`)) {
        settingsDefaultStyle.value = prev;
      }
    }
    if (settingsDefaultUnits && f.units) {
      const unitOptions = gatherSelectOptions(f.units);
      const prev = settingsDefaultUnits.value;
      settingsDefaultUnits.innerHTML = "";
      unitOptions.forEach(opt => {
        const optionEl = document.createElement("option");
        optionEl.value = opt.value;
        optionEl.textContent = opt.label;
        settingsDefaultUnits.appendChild(optionEl);
      });
      if (prev && settingsDefaultUnits.querySelector(`option[value="${prev}"]`)) {
        settingsDefaultUnits.value = prev;
      }
    }
  }

  function applyPreferenceSelections() {
    if (!settingsDefaultStyle || !settingsDefaultUnits) return;
    isUpdatingPreferenceUI = true;
    const styleValue = sanitizeStylePreference(userPreferences.defaultStyle);
    const sanitizedUnits = sanitizeUnitsPreference(userPreferences.defaultUnits);
    const sanitizedMode = sanitizeAutoDisplayMode(userPreferences.autoDisplayMode);
    const sanitizedFormat = sanitizeCustomFormat(userPreferences.defaultCustomFormat);
    if (settingsDefaultStyle.querySelector(`option[value="${styleValue}"]`)) {
      settingsDefaultStyle.value = styleValue;
    } else if (settingsDefaultStyle.options.length) {
      settingsDefaultStyle.selectedIndex = 0;
    }
    if (settingsDefaultUnits.querySelector(`option[value="${sanitizedUnits}"]`)) {
      settingsDefaultUnits.value = sanitizedUnits;
    } else if (settingsDefaultUnits.options.length) {
      settingsDefaultUnits.selectedIndex = 0;
    }
    if (settingsAutoUnitsMode) {
      if (settingsAutoUnitsMode.querySelector(`option[value="${sanitizedMode}"]`)) {
        settingsAutoUnitsMode.value = sanitizedMode;
      } else if (settingsAutoUnitsMode.options.length) {
        settingsAutoUnitsMode.selectedIndex = 0;
      }
    }
    if (settingsCustomFormat) {
      settingsCustomFormat.value = sanitizedFormat;
    }
    settingsSaveAnimation.value = userPreferences.saveAnimationBehavior;
    settingsAutoDelete.checked = userPreferences.autoDeleteOnFinish;
    $("#settingsWheelOdds").hidden = !canUseWheel();
    $("#settingsWheelOddsDefault").value = userPreferences.wheelOddsDefault;
    $("#settingsWheelOddsOverrides").checked = userPreferences.wheelOddsOverrides;
    isUpdatingPreferenceUI = false;
    updateSettingsCustomFormatVisibility();
  }

  function updateSettingsCustomFormatVisibility() {
    if (!settingsCustomFormatRow || !settingsDefaultUnits) return;
    const show = settingsDefaultUnits.value === "custom";
    settingsCustomFormatRow.classList.toggle("invisible", !show);
  }

  function updateLoopFeatureToggle() {
    if (!settingsLoopsSection || !settingsLoopsToggle) return;
    const allowed = userCanAccessLoopsFeature();
    settingsLoopsSection.classList.toggle("invisible", !allowed);
    if (!allowed) {
      settingsLoopsToggle.checked = false;
    } else {
      settingsLoopsToggle.checked = !!userPreferences.loopsEnabled;
    }
  }
  
  function updatePercentHoverToggle() {
    if (!settingsPercentHover) return;
    settingsPercentHover.checked = !!userPreferences.percentHoverEnabled;
  }

  function updateLoopingMonthlyModeFields() {
    if (!f.loopMonthlyControls) return;
    const controlsVisible = !f.loopMonthlyControls.classList.contains("invisible");
    const mode = f.loopMonthlyMode ? f.loopMonthlyMode.value : "day";
    if (f.loopMonthlyDayRow) {
      f.loopMonthlyDayRow.classList.toggle("invisible", !(controlsVisible && mode === "day"));
    }
    if (f.loopMonthlyOrdinalRow) {
      f.loopMonthlyOrdinalRow.classList.toggle("invisible", !(controlsVisible && mode === "weekday"));
    }
  }

  function getLoopIntervalValue() {
    if (!f.loopInterval) return 1;
    const numeric = Number(f.loopInterval.value);
    if (!Number.isFinite(numeric)) return 1;
    const floored = Math.floor(numeric);
    return Math.max(1, floored);
  }

  function refreshWeeklyStartOptions(desiredValue = null) {
    if (!f.loopWeekStartOffset) return;
    const select = f.loopWeekStartOffset;
    const interval = getLoopIntervalValue();
    const desiredNumeric = desiredValue != null ? Number(desiredValue) : Number(select.value);
    let normalized = Number.isFinite(desiredNumeric) ? Math.floor(desiredNumeric) : 0;
    const modulo = Math.max(1, interval);
    normalized = ((normalized % modulo) + modulo) % modulo;
    select.innerHTML = "";
    for (let i = 0; i < Math.max(1, interval); i++) {
      const option = document.createElement("option");
      option.value = String(i);
      if (i === 0) {
        option.textContent = "Start this week";
      } else if (i === 1) {
        option.textContent = "Start next week";
      } else {
        option.textContent = `Start in ${i} weeks`;
      }
      select.appendChild(option);
    }
    select.value = String(Math.min(normalized, Math.max(interval - 1, 0)));
  }

  function updateWeeklyStartVisibility() {
    if (!f.loopWeekStartRow) return;
    if (!f.loopDatetimeFields) return;
    const datetimeVisible = !f.loopDatetimeFields.classList.contains("invisible");
    const unit = f.loopUnit ? f.loopUnit.value : "day";
    const interval = getLoopIntervalValue();
    const show = datetimeVisible && unit === "week" && interval > 1;
    f.loopWeekStartRow.classList.toggle("invisible", !show);
  }

  function updateWeeklyStartControls(desiredValue = null) {
    refreshWeeklyStartOptions(desiredValue);
    updateWeeklyStartVisibility();
  }

  function updateLoopingUnitFields() {
    if (!f.loopDatetimeFields) return;
    const datetimeVisible = !f.loopDatetimeFields.classList.contains("invisible");
    const unit = f.loopUnit ? f.loopUnit.value : "day";
    const showWeekly = datetimeVisible && unit === "week";
    if (f.loopWeeklyControls) {
      f.loopWeeklyControls.classList.toggle("invisible", !showWeekly);
    }
    const showMonthly = datetimeVisible && unit === "month";
    if (f.loopMonthlyControls) {
      f.loopMonthlyControls.classList.toggle("invisible", !showMonthly);
      if (!showMonthly) {
        if (f.loopMonthlyDayRow) f.loopMonthlyDayRow.classList.add("invisible");
        if (f.loopMonthlyOrdinalRow) f.loopMonthlyOrdinalRow.classList.add("invisible");
      } else {
        updateLoopingMonthlyModeFields();
      }
    }
    const intervalField = f.loopInterval ? f.loopInterval.closest('.field') : null;
    if (intervalField) {
      intervalField.classList.toggle('invisible', unit === "shortterm");
    }
    if (f.loopShortTermSummary) {
      const shouldShow = datetimeVisible && unit === "shortterm";
      f.loopShortTermSummary.classList.toggle("invisible", !shouldShow);
    }
    updateWeeklyStartControls();
    updateShortTermSummary();
  }

  function ensureShortTermTarget() {
    if (!f.when || !f.loopUnit || f.loopUnit.value !== "shortterm") return;
    if (!f.loopEnabled || !f.loopEnabled.checked) return;
    if (!f.mode || f.mode.value !== "datetime") return;
    const events = Array.isArray(shortTermEventsDraft) ? shortTermEventsDraft : [];
    if (!events.length) return;
    const next = findNextShortTermOccurrence(events, now());
    if (next && Number.isFinite(next.timestamp)) {
      try {
        f.when.value = toLocalDatetime(new Date(next.timestamp));
      } catch (err) {
        // ignore assignment failures
      }
    }
  }

  function updateShortTermSummary() {
    if (!f.loopShortTermSummary || !f.loopShortTermSummaryText) return;
    if (!f.loopUnit || f.loopUnit.value !== "shortterm") return;
    const loopsAvailable = isLoopsFeatureEnabled();
    const mode = f.mode ? f.mode.value : "duration";
    const events = Array.isArray(shortTermEventsDraft) ? shortTermEventsDraft : [];
    const loopsChecked = !!(f.loopEnabled && f.loopEnabled.checked);
    if (!loopsAvailable) {
      f.loopShortTermSummaryText.textContent = "Loops are unavailable for this account.";
      return;
    }
    if (mode !== "datetime") {
      f.loopShortTermSummaryText.textContent = "Short term schedules work with target timers.";
      return;
    }
    if (!events.length) {
      f.loopShortTermSummaryText.textContent = "Add events to get started.";
      return;
    }
    const next = findNextShortTermOccurrence(events, now());
    if (!loopsChecked) {
      if (next) {
        f.loopShortTermSummaryText.textContent = `Next up: ${next.event.label} — ${describeShortTermOccurrence(next.event, next.timestamp)}. Enable looping to activate.`;
      } else {
        f.loopShortTermSummaryText.textContent = "Enable looping to activate this schedule.";
      }
      return;
    }
    if (next) {
      f.loopShortTermSummaryText.textContent = `Next: ${next.event.label} — ${describeShortTermOccurrence(next.event, next.timestamp)}`;
      ensureShortTermTarget();
    } else {
      f.loopShortTermSummaryText.textContent = "No upcoming events — we'll pause after the current countdown.";
    }
  }

  function createDefaultShortTermEvent(type = "weekly") {
    const base = new Date();
    base.setSeconds(0, 0);
    base.setMinutes(base.getMinutes() + 5);
    const roundedMinutes = Math.min(55, Math.ceil(base.getMinutes() / 5) * 5);
    if (roundedMinutes >= 60) {
      base.setHours(base.getHours() + 1);
      base.setMinutes(0);
    } else {
      base.setMinutes(roundedMinutes);
    }
    const hour = base.getHours();
    const minute = base.getMinutes();
    if (type === "single") {
      const dateStr = toLocalDateInputValue(base);
      return {
        id: uid("ste_"),
        label: "New event",
        type: "single",
        date: dateStr,
        hour,
        minute,
        timestamp: combineDateAndTime(dateStr, hour, minute)
      };
    }
    return {
      id: uid("ste_"),
      label: "New event",
      type: "weekly",
      weekdays: [base.getDay()],
      weekday: base.getDay(),
      hour,
      minute,
      intervalWeeks: 1,
      anchorWeekStart: normalizeWeekStartTimestamp(base.getTime())
    };
  }

  function buildShortTermEventRow(event) {
    const row = document.createElement("div");
    row.className = "shortterm-event";
    row.dataset.id = event.id;

    const header = document.createElement("div");
    header.className = "shortterm-event-header";

    const labelInput = document.createElement("input");
    labelInput.type = "text";
    labelInput.placeholder = "Event name";
    labelInput.value = event.label || "";
    labelInput.addEventListener("input", () => {
      event.label = labelInput.value;
    });
    header.appendChild(labelInput);

    const typeSelect = document.createElement("select");
    typeSelect.innerHTML = '<option value="weekly">Weekly</option><option value="single">One-time</option>';
    typeSelect.value = event.type === "single" ? "single" : "weekly";
    typeSelect.addEventListener("change", () => {
      const newType = typeSelect.value === "single" ? "single" : "weekly";
      event.type = newType;
      if (newType === "single") {
        const base = new Date();
        event.date = event.date || toLocalDateInputValue(base);
        event.timestamp = combineDateAndTime(event.date, event.hour, event.minute);
        delete event.intervalWeeks;
        delete event.anchorWeekStart;
      } else {
        let nextWeekdays = Array.isArray(event.weekdays) ? event.weekdays.map(day => Number(day)) : [];
        nextWeekdays = nextWeekdays.filter(Number.isFinite).map(day => clamp(Math.round(day), 0, 6));
        if (!nextWeekdays.length) {
          const fallback = Number(event.weekday);
          nextWeekdays = [Number.isFinite(fallback) ? clamp(Math.round(fallback), 0, 6) : new Date().getDay()];
        }
        nextWeekdays = Array.from(new Set(nextWeekdays)).sort((a, b) => a - b);
        event.weekdays = nextWeekdays;
        event.weekday = event.weekdays[0];
        const numericInterval = Math.max(1, Math.floor(Number(event.intervalWeeks ?? 1)) || 1);
        event.intervalWeeks = Number.isFinite(numericInterval) && numericInterval > 0 ? numericInterval : 1;
        delete event.date;
        delete event.timestamp;
        delete event.anchorWeekStart;
      }
      renderShortTermEventList();
    });
    header.appendChild(typeSelect);

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "btn icon shortterm-remove";
    removeBtn.title = "Remove";
    removeBtn.setAttribute("aria-label", "Remove event");
    removeBtn.textContent = "✕";
    removeBtn.addEventListener("click", () => {
      shortTermDialogEvents = shortTermDialogEvents.filter(ev => ev.id !== event.id);
      renderShortTermEventList();
    });
    header.appendChild(removeBtn);

    row.appendChild(header);

    const body = document.createElement("div");
    body.className = "shortterm-event-body";
    if (event.type === "single") {
      const dateInput = document.createElement("input");
      dateInput.type = "date";
      dateInput.value = event.date || toLocalDateInputValue(new Date());
      dateInput.addEventListener("change", () => {
        event.date = dateInput.value;
        event.timestamp = combineDateAndTime(event.date, event.hour, event.minute);
      });
      body.appendChild(dateInput);

      const timeInput = document.createElement("input");
      timeInput.type = "time";
      timeInput.value = formatTimeOfDay(event.hour, event.minute);
      timeInput.addEventListener("change", () => {
        const parsed = parseTimeOfDay(timeInput.value);
        if (parsed) {
          event.hour = parsed.hour;
          event.minute = parsed.minute;
          event.timestamp = combineDateAndTime(event.date || toLocalDateInputValue(new Date()), event.hour, event.minute);
        }
      });
      body.appendChild(timeInput);
    } else {
      let initialWeekdays = Array.isArray(event.weekdays) ? event.weekdays.map(day => Number(day)) : [];
      initialWeekdays = initialWeekdays.filter(Number.isFinite).map(day => clamp(Math.round(day), 0, 6));
      if (!initialWeekdays.length) {
        const fallback = Number(event.weekday);
        initialWeekdays = [Number.isFinite(fallback) ? clamp(Math.round(fallback), 0, 6) : new Date().getDay()];
      }
      initialWeekdays = Array.from(new Set(initialWeekdays)).sort((a, b) => a - b);
      event.weekdays = initialWeekdays;
      event.weekday = initialWeekdays[0];
      let intervalWeeks = Math.max(1, Math.floor(Number(event.intervalWeeks ?? 1)) || 1);
      if (!Number.isFinite(intervalWeeks) || intervalWeeks < 1) intervalWeeks = 1;
      event.intervalWeeks = intervalWeeks;

      const weekdaysContainer = document.createElement("div");
      weekdaysContainer.className = "shortterm-weekdays";
      const selectedSet = new Set(initialWeekdays);
      const syncWeekdaysFromInputs = () => {
        const selected = Array.from(weekdaysContainer.querySelectorAll('input[type="checkbox"]'))
          .filter(cb => cb.checked)
          .map(cb => clamp(Math.round(Number(cb.value)), 0, 6))
          .sort((a, b) => a - b);
        if (!selected.length) {
          return false;
        }
        event.weekdays = selected;
        event.weekday = selected[0];
        delete event.anchorWeekStart;
        return true;
      };
      WEEKDAY_NAMES.forEach((name, index) => {
        const labelEl = document.createElement("label");
        labelEl.className = "shortterm-weekday";
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.value = String(index);
        checkbox.checked = selectedSet.has(index);
        checkbox.addEventListener("change", () => {
          if (!syncWeekdaysFromInputs()) {
            checkbox.checked = true;
            syncWeekdaysFromInputs();
          }
          refreshStartWeekSelection();
          commitStartWeek();
        });
        const span = document.createElement("span");
        span.textContent = name.slice(0, 3);
        labelEl.appendChild(checkbox);
        labelEl.appendChild(span);
        weekdaysContainer.appendChild(labelEl);
      });
      syncWeekdaysFromInputs();
      body.appendChild(weekdaysContainer);

      const timeInput = document.createElement("input");
      timeInput.type = "time";
      timeInput.value = formatTimeOfDay(event.hour, event.minute);
      timeInput.addEventListener("change", () => {
        const parsed = parseTimeOfDay(timeInput.value);
        if (parsed) {
          event.hour = parsed.hour;
          event.minute = parsed.minute;
          delete event.anchorWeekStart;
          refreshStartWeekSelection();
          commitStartWeek();
        }
      });
      body.appendChild(timeInput);

      const intervalContainer = document.createElement("div");
      intervalContainer.className = "shortterm-interval";

      const intervalLabel = document.createElement("span");
      intervalLabel.textContent = "Repeat every";
      intervalContainer.appendChild(intervalLabel);

      const intervalInput = document.createElement("input");
      intervalInput.type = "number";
      intervalInput.min = "1";
      intervalInput.inputMode = "numeric";
      intervalInput.value = String(intervalWeeks);
      intervalInput.setAttribute("aria-label", "Repeat every X weeks");

      const intervalSuffix = document.createElement("span");
      const updateIntervalSuffix = value => {
        const display = Number.isFinite(value) ? value : 1;
        intervalSuffix.textContent = display === 1 ? "week" : "weeks";
      };

      const getIntervalWeeks = () => {
        let numeric = Math.floor(Number(intervalInput.value));
        if (!Number.isFinite(numeric) || numeric < 1) {
          numeric = Math.floor(Number(event.intervalWeeks ?? intervalWeeks));
        }
        if (!Number.isFinite(numeric) || numeric < 1) {
          numeric = 1;
        }
        return numeric;
      };

      const startWeekContainer = document.createElement("div");
      startWeekContainer.className = "shortterm-weekstart";

      const startWeekLabel = document.createElement("span");
      startWeekLabel.textContent = "Start on";
      startWeekContainer.appendChild(startWeekLabel);

      const startWeekSelect = document.createElement("select");
      startWeekSelect.setAttribute("aria-label", "Select which week the rotation starts");
      startWeekContainer.appendChild(startWeekSelect);

      const computeStartWeekOffset = interval => {
        if (!Number.isFinite(interval) || interval < 1) return 0;
        const baseWeek = normalizeWeekStartTimestamp(now());
        let anchor = Number(event.anchorWeekStart);
        if (Number.isFinite(anchor)) {
          anchor = normalizeWeekStartTimestamp(anchor);
        } else {
          anchor = NaN;
        }
        if (!Number.isFinite(anchor)) return 0;
        if (anchor >= baseWeek) {
          const diffWeeks = Math.round((anchor - baseWeek) / WEEK_MS);
          return ((diffWeeks % interval) + interval) % interval;
        }
        const diffWeeks = Math.round((baseWeek - anchor) / WEEK_MS);
        return (interval - (diffWeeks % interval)) % interval;
      };

      const refreshStartWeekSelection = () => {
        const interval = getIntervalWeeks();
        startWeekSelect.innerHTML = "";
        if (interval <= 1) {
          startWeekContainer.classList.add("invisible");
          return;
        }
        startWeekContainer.classList.remove("invisible");
        for (let i = 0; i < interval; i++) {
          const option = document.createElement("option");
          option.value = String(i);
          if (i === 0) {
            option.textContent = "Start this week";
          } else if (i === 1) {
            option.textContent = "Start next week";
          } else {
            option.textContent = `Start in ${i} weeks`;
          }
          startWeekSelect.appendChild(option);
        }
        const offset = computeStartWeekOffset(interval);
        if (startWeekSelect.querySelector(`option[value="${offset}"]`)) {
          startWeekSelect.value = String(offset);
        } else {
          startWeekSelect.value = "0";
        }
      };

      const commitStartWeek = () => {
        const interval = getIntervalWeeks();
        if (interval <= 1) {
          delete event.anchorWeekStart;
          return;
        }
        let offset = Math.floor(Number(startWeekSelect.value));
        if (!Number.isFinite(offset) || offset < 0) offset = 0;
        if (offset >= interval) offset = interval - 1;
        const baseWeek = normalizeWeekStartTimestamp(now());
        const anchor = baseWeek + offset * WEEK_MS;
        event.anchorWeekStart = anchor;
      };

      updateIntervalSuffix(intervalWeeks);
      refreshStartWeekSelection();
      if (!Number.isFinite(Number(event.anchorWeekStart))) {
        commitStartWeek();
      }

      const commitInterval = () => {
        let numeric = Math.floor(Number(intervalInput.value));
        if (!Number.isFinite(numeric) || numeric < 1) {
          numeric = 1;
        }
        intervalInput.value = String(numeric);
        event.intervalWeeks = numeric;
        delete event.anchorWeekStart;
        updateIntervalSuffix(numeric);
        refreshStartWeekSelection();
        commitStartWeek();
      };

      intervalInput.addEventListener("change", commitInterval);
      intervalInput.addEventListener("blur", commitInterval);
      intervalInput.addEventListener("input", () => {
        const numeric = Math.floor(Number(intervalInput.value));
        updateIntervalSuffix(Number.isFinite(numeric) && numeric >= 1 ? numeric : 1);
        refreshStartWeekSelection();
      });

      startWeekSelect.addEventListener("change", () => {
        commitStartWeek();
        refreshStartWeekSelection();
      });

      intervalContainer.appendChild(intervalInput);
      intervalContainer.appendChild(intervalSuffix);
      body.appendChild(intervalContainer);
      body.appendChild(startWeekContainer);
    }
    row.appendChild(body);
    return row;
  }

  function renderShortTermEventList() {
    if (!shortTermEventsList || !shortTermEventsEmpty) return;
    shortTermEventsList.innerHTML = "";
    if (!Array.isArray(shortTermDialogEvents) || shortTermDialogEvents.length === 0) {
      shortTermEventsEmpty.classList.remove("invisible");
      return;
    }
    shortTermEventsEmpty.classList.add("invisible");
    shortTermDialogEvents.forEach(event => {
      shortTermEventsList.appendChild(buildShortTermEventRow(event));
    });
  }

  function closeShortTermDialog() {
    if (!shortTermDialog) return;
    try {
      shortTermDialog.close();
    } catch (err) {
      shortTermDialog.removeAttribute("open");
    }
    shortTermDialogEvents = [];
  }

  function openShortTermDialog({ autoCreate = false } = {}) {
    if (!shortTermDialog) return;
    shortTermDialogEvents = cloneShortTermEvents(shortTermEventsDraft);
    if (autoCreate && shortTermDialogEvents.length === 0) {
      shortTermDialogEvents.push(createDefaultShortTermEvent("weekly"));
    }
    if (shortTermEventsEmpty) shortTermEventsEmpty.classList.add("invisible");
    renderShortTermEventList();
    try {
      shortTermDialog.showModal();
    } catch (err) {
      shortTermDialog.setAttribute("open", "");
    }
  }

  function handleShortTermSave() {
    const sanitized = sanitizeShortTermEvents(shortTermDialogEvents);
    shortTermEventsDraft = cloneShortTermEvents(sanitized);
    closeShortTermDialog();
    if (sanitized.length && f.when) {
      const next = findNextShortTermOccurrence(sanitized, now());
      if (next && Number.isFinite(next.timestamp)) {
        try {
          f.when.value = toLocalDatetime(new Date(next.timestamp));
        } catch (err) {
          // ignore assignment failure
        }
      }
    }
    updateShortTermSummary();
    ensureShortTermTarget();
  }

  function updateLoopingFieldsForMode() {
    if (!f.loopDetails) return;
    const loopsAvailable = isLoopsFeatureEnabled();
    const mode = f.mode ? f.mode.value : "duration";
    const supported = mode === "duration" || mode === "datetime";
    const toggleChecked = loopsAvailable && supported && !!(f.loopEnabled && f.loopEnabled.checked);
    if (f.loopDurationNote) {
      f.loopDurationNote.classList.toggle("invisible", !(toggleChecked && mode === "duration"));
    }
    if (f.loopDatetimeFields) {
      f.loopDatetimeFields.classList.toggle("invisible", !(toggleChecked && mode === "datetime"));
    }
    if (!toggleChecked && f.loopDatetimeFields) {
      f.loopDatetimeFields.classList.add("invisible");
    }
    if (f.loopAlignRow) {
      f.loopAlignRow.classList.toggle("invisible", !(toggleChecked && mode === "datetime"));
    }
    updateLoopingUnitFields();
    updateLoopStartFields();
  }

  function updateLoopingSectionVisibility() {
    if (!f.loopDetails) return;
    const loopsAvailable = isLoopsFeatureEnabled();
    const mode = f.mode ? f.mode.value : "duration";
    const supported = mode === "duration" || mode === "datetime";
    const shouldShow = loopsAvailable && supported;
    f.loopDetails.classList.toggle("invisible", !shouldShow);
    if (!loopsAvailable && f.loopEnabled) {
      f.loopEnabled.checked = false;
    }
    updateLoopingFieldsForMode();
  }

  function updateDefaultSettingsSection() {
    if (!settingsDefaultsSection) return;
    const shouldShow = !!currentUser && userCanAccessDefaultSettings();
    settingsDefaultsSection.classList.toggle("invisible", !shouldShow);
    if (!shouldShow) {
      return;
    }
    populateDefaultSettingsOptions();
    applyPreferenceSelections();
    renderPreferencesStatus();
  }

  function handlePreferenceFieldChange() {
    if (isUpdatingPreferenceUI) return;
    if (!settingsDefaultStyle || !settingsDefaultUnits) return;
    updateSettingsCustomFormatVisibility();
    const pending = sanitizePreferences({
      ...userPreferences,
      saveAnimationBehavior: settingsSaveAnimation.value,
      autoDeleteOnFinish: settingsAutoDelete.checked,
      wheelOddsDefault: $("#settingsWheelOddsDefault").value,
      wheelOddsOverrides: $("#settingsWheelOddsOverrides").checked,
      defaultStyle: settingsDefaultStyle.value,
      formatPresets: userPreferences.formatPresets,
      defaultUnits: settingsDefaultUnits.value,
      autoDisplayMode: settingsAutoUnitsMode ? settingsAutoUnitsMode.value : undefined,
      defaultCustomFormat: settingsCustomFormat ? settingsCustomFormat.value : undefined
    });
    const current = sanitizePreferences(userPreferences);
    if (
      pending.saveAnimationBehavior === current.saveAnimationBehavior &&
      pending.autoDeleteOnFinish === current.autoDeleteOnFinish &&
      pending.wheelOddsDefault === current.wheelOddsDefault &&
      pending.wheelOddsOverrides === current.wheelOddsOverrides &&
      pending.defaultStyle === current.defaultStyle &&
      pending.defaultUnits === current.defaultUnits &&
      pending.autoDisplayMode === current.autoDisplayMode &&
      pending.defaultCustomFormat === current.defaultCustomFormat
    ) {
      restorePersistedPreferenceStatus();
    } else {
      setPreferencesStatus("Unsaved changes — click Save Defaults.", "warning");
    }
  }

  async function handlePreferencesSave() {
    if (!settingsDefaultStyle || !settingsDefaultUnits) return;
    if (!currentUser || !userCanAccessDefaultSettings()) {
      setPreferencesStatus("Only beta testers, special access, or the owner can change defaults.", "error");
      return;
    }

    const pending = sanitizePreferences({
      ...userPreferences,
      saveAnimationBehavior: settingsSaveAnimation.value,
      autoDeleteOnFinish: settingsAutoDelete.checked,
      wheelOddsDefault: $("#settingsWheelOddsDefault").value,
      wheelOddsOverrides: $("#settingsWheelOddsOverrides").checked,
      defaultStyle: settingsDefaultStyle.value,
      formatPresets: userPreferences.formatPresets,
      defaultUnits: settingsDefaultUnits.value,
      autoDisplayMode: settingsAutoUnitsMode ? settingsAutoUnitsMode.value : undefined,
      defaultCustomFormat: settingsCustomFormat ? settingsCustomFormat.value : undefined
    });

    const current = sanitizePreferences(userPreferences);
    const unchanged = pending.saveAnimationBehavior === current.saveAnimationBehavior &&
      pending.autoDeleteOnFinish === current.autoDeleteOnFinish &&
      pending.wheelOddsDefault === current.wheelOddsDefault &&
      pending.wheelOddsOverrides === current.wheelOddsOverrides &&
      pending.defaultStyle === current.defaultStyle &&
      pending.defaultUnits === current.defaultUnits &&
      pending.autoDisplayMode === current.autoDisplayMode &&
      pending.defaultCustomFormat === current.defaultCustomFormat;
    if (unchanged) {
      setPreferencesStatus("Defaults unchanged.", "neutral", { persist: true });
      return;
    }

    applyPreferencesToState(pending, { save: true });
    if (settingsDefaultsSaveBtn) settingsDefaultsSaveBtn.disabled = true;
    setPreferencesStatus("Saving defaults...", "warning");

    try {
      const pushed = await pushPreferencesToCloud();
      if (pushed) {
        setPreferencesStatus("Defaults saved to your account.", "success", { persist: true });
      } else {
        setPreferencesStatus("Defaults saved locally. We'll sync them when you're online.", "warning", { persist: true });
      }
    } catch (error) {
      if (error.message === "account-not-found") {
        setPreferencesStatus("Cloud account missing. Defaults saved locally only.", "error", { persist: true });
      } else {
        console.error("Failed to save preferences to the cloud:", error);
        setPreferencesStatus("Defaults saved locally. Cloud sync failed.", "error");
      }
    } finally {
      if (settingsDefaultsSaveBtn) settingsDefaultsSaveBtn.disabled = false;
    }
  }

  function getDefaultTimerStyle() {
    return sanitizeStylePreference(userPreferences.defaultStyle);
  }

  function getDefaultTimerUnits() {
    return sanitizeUnitsPreference(userPreferences.defaultUnits);
  }

  function getDefaultCustomFormat() {
    return sanitizeCustomFormat(userPreferences.defaultCustomFormat);
  }

  function getAutoDisplayMode() {
    return sanitizeAutoDisplayMode(userPreferences.autoDisplayMode);
  }

  function resolveCustomFormatValue(rawFormat) {
    return sanitizeCustomFormat(rawFormat);
  }

  function resolveFormatForUnits(unitsValue, inputValue) {
    if (unitsValue === "custom") {
      return resolveCustomFormatValue(inputValue);
    }
    const trimmed = typeof inputValue === "string" ? inputValue.trim() : "";
    return trimmed || DEFAULT_PREFERENCES.defaultCustomFormat;
  }

  async function updateAndSaveTimers(newTimersArray = null, { automatic = false } = {}) {
    if (automatic && currentUser && !verifiedTimerBoard) return;
    const draft = newTimersArray || timers;
    let next = draft;
    if (currentUser) {
      const stored = JSON.parse(localStorage.getItem(KEY_TIMERS) || "[]").map(migrateTimer);
      const merge = mergeTimerChanges(displayedTimerBaseline, draft.map(migrateTimer), stored);
      if (merge.conflict) archiveSyncBoard(currentUser.id, draft);
      next = merge.timers;
      if (!activeSyncBaseline(currentUser.id)) {
        localStorage.setItem(syncStorageKey("base", currentUser.id), JSON.stringify([...timerSyncIndex(stored)]));
      }
    }
    localStorage.setItem(KEY_TIMERS, JSON.stringify(next));
    timers = next;
    displayedTimerBaseline = timerSyncIndex(timers.map(migrateTimer));
    render();

    if (currentUser) {
      renderSyncRecovery();
      queuedTimerSync = true;
      await syncTimers();
    }
  }

  function load(){
    cloudAccountMissing = false;
    try {
      const userRaw = localStorage.getItem(KEY_USER);
      if (userRaw && cloud?.hasSession()) {
        currentUser = JSON.parse(userRaw);
        if (currentUser) {
          if (!currentUser.id && currentUser._id) {
            currentUser.id = currentUser._id;
          }
          delete currentUser._id;
          currentUser.role = ROLE_STANDARD;
          delete currentUser.agentConnections;
          delete currentUser.Role;
          localStorage.setItem(KEY_USER, JSON.stringify(currentUser));
        }
      }
      const owner = localStorage.getItem("hyperTimer_sync_boardAccount");
      if (currentUser?.id && owner !== currentUser.id) {
        localStorage.removeItem(syncStorageKey("base", currentUser.id));
        localStorage.setItem("hyperTimer_sync_boardAccount", currentUser.id);
      }
      const raw = localStorage.getItem(KEY_TIMERS);
      if (raw){ const data = JSON.parse(raw); if (Array.isArray(data)) timers = data.map(migrateTimer); }
      loadTemplatesForAccount();
    } catch(e){ console.warn("load failed", e); }
    displayedTimerBaseline = timerSyncIndex(timers);
    applyPreferencesToState(loadPreferencesForCurrentUser(), { save: false });
    persistedPreferenceStatus = { message: "", tone: "neutral" };
    lastPreferenceStatus = { message: "", tone: "neutral" };
    renderPreferencesStatus();
    updateUIForLoginState();
    if (currentUser) syncTimers().then(() => refreshSmartTimers());
    else refreshSmartTimers();
  }

  function templateStorageKey(account) { return syncStorageKey("templates", account); }

  function readStoredTemplates(key) {
    const data = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(data) ? data.map(migrateTemplate) : [];
  }

  function loadTemplatesForAccount() {
    const account = currentUser?.id;
    templates = [...readStoredTemplates(TPL), ...(account ? readStoredTemplates(templateStorageKey(account)) : [])];
  }

  function saveTemplates() {
    const account = currentUser?.id;
    if (!account) {
      localStorage.setItem(TPL, JSON.stringify(templates));
      return;
    }
    const localIds = new Set(readStoredTemplates(TPL).map(template => template.id));
    localStorage.setItem(TPL, JSON.stringify(templates.filter(template => localIds.has(template.id))));
    localStorage.setItem(templateStorageKey(account), JSON.stringify(templates.filter(template => !localIds.has(template.id))));
    queuedTimerSync = true;
    void syncTimers();
  }

  async function syncTemplates(account, remote, stillSignedIn) {
    if (!Array.isArray(remote.templates)) return;
    const key = templateStorageKey(account);
    const baseKey = syncStorageKey("templateBase", account);
    const savedBase = JSON.parse(localStorage.getItem(baseKey) || "[]");
    const baseline = new Map(savedBase);
    const local = readStoredTemplates(key);
    const cloudTemplates = remote.templates.map(migrateTemplate);
    const merge = mergeTimerChanges(baseline, local, cloudTemplates);
    const ids = list => list.map(template => String(template.id));
    const cloudOrder = ids(cloudTemplates);
    const localOrder = ids(local);
    const reorder = JSON.stringify([...baseline.keys()]) === JSON.stringify(cloudOrder)
      && JSON.stringify(localOrder) !== JSON.stringify(cloudOrder);
    const merged = reorder
      ? [...merge.timers].sort((left, right) => localOrder.indexOf(String(left.id)) - localOrder.indexOf(String(right.id)))
      : merge.timers;
    if (merge.conflict) localStorage.setItem(syncStorageKey("templateRecovery", account), JSON.stringify(local));
    if (merge.changed || (reorder && JSON.stringify(ids(merged)) !== JSON.stringify(cloudOrder))) {
      await cloud.patch({ templates: merged }, remote.revision);
      if (!stillSignedIn()) return;
    }
    localStorage.setItem(baseKey, JSON.stringify([...timerSyncIndex(merged)]));
    const newest = readStoredTemplates(key);
    const editedDuringSave = JSON.stringify(newest) !== JSON.stringify(local);
    if (editedDuringSave) {
      // The next sync reconciles edits made while this save was in flight.
      queuedTimerSync = true;
      const next = mergeTimerChanges(timerSyncIndex(local), newest, merged);
      localStorage.setItem(key, JSON.stringify(next.timers));
    } else {
      localStorage.setItem(key, JSON.stringify(merged));
    }
    loadTemplatesForAccount();
    if ($("#templateLibrary").open && !editor.open) openTemplateMenu();
  }

  function migrateTimer(t){
    const out = {...t};
    out.triggers = out.triggers || [];
    out.prestigeLevel = out.prestigeLevel || 0;
    out.loopConfig = sanitizeLoopConfig(out.loopConfig, out.mode, out.mode === "datetime" ? out.targetMs : null);
    out.loopCount = Math.max(0, Math.floor(Number(out.loopCount) || 0));
    out.color = normalizeColorString(out.color);
    out.color2 = normalizeColorString(out.color2, out.color);
    if (out.mode === "datetime" || out.mode === "smart"){
      if (typeof out.targetMs !== "number"){
        const guess = (typeof out.target === "string") ? Date.parse(out.target) : Number(out.target);
        out.targetMs = isNaN(guess)? Date.now() + 3600000 : guess;
      }
    }
    out.total0 = out.total0 || baseTotal(out);
    if (!out.mb_plan){ out.mb_plan = planMultiBar(Math.max(1000, out.total0), out.mb_bars||null, out.mb_ticks||null); }
    if (out.style === "pro"){
      ensureProSplitState(out);
    }
    if (out.units === "custom") {
      out.format = resolveCustomFormatValue(out.format);
    } else if (typeof out.format === "string") {
      out.format = out.format.trim() || DEFAULT_PREFERENCES.defaultCustomFormat;
    } else {
      out.format = DEFAULT_PREFERENCES.defaultCustomFormat;
    }
    return out;
  }

  function migrateTemplate(tpl){
    if (tpl.fields) return tpl;
    const out = {...tpl};
    out.color = normalizeColorString(out.color);
    out.color2 = normalizeColorString(out.color2, out.color);
    out.loopConfig = sanitizeLoopConfig(out.loopConfig, out.mode || "duration", out.targetMs ?? null);
    if (out.style === "pro"){
      ensureProSplitState(out);
    }
    if (out.units === "custom") {
      out.format = resolveCustomFormatValue(out.format);
    } else if (typeof out.format === "string") {
      out.format = out.format.trim() || DEFAULT_PREFERENCES.defaultCustomFormat;
    } else {
      out.format = DEFAULT_PREFERENCES.defaultCustomFormat;
    }
    return out;
  }

  async function getExpectedDate(url) {
    try {
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`HTTP error ${response.status}`);
      }
      const data = await response.json();
      const answers = (Array.isArray(data) ? data[0] : data).answers;
      let weightedSum = 0;
      let probSum = 0;
      answers.forEach(ans => {
        if (!Number.isFinite(ans.midpoint) || !Number.isFinite(ans.prob) || ans.prob <= 0) return;
        weightedSum += ans.midpoint * ans.prob;
        probSum += ans.prob;
      });
      const expectedTimestamp = weightedSum / probSum;
      const date = new Date(expectedTimestamp);
      const ptDate = new Date(
        date.toLocaleString("en-US", { timeZone: "America/Los_Angeles" })
      );
      ptDate.setHours(0, 0, 0, 0);
      return ptDate.getTime();
    } catch (err) {
      console.error("Error:", err);
      return null;
    }
  }

  async function refreshSmartTimers(){
    if (currentUser && !verifiedTimerBoard) return;
    let changed = false;
    await Promise.all(timers.map(async t => {
      if (t.mode === "smart" && t.smartMethod === "manifold" && t.smartUrl) {
        const ts = await getExpectedDate(t.smartUrl);
        if (!timers.includes(t)) return;
        if (ts && ts !== t.targetMs) {
          t.targetMs = ts;
          if (typeof t.startOverrideMs === "number") {
            t.start = t.startOverrideMs;
          } else if (typeof t.startOverridePct === "number") {
            const p = t.startOverridePct / 100;
            const nowTs = now();
            let candidate = (nowTs - p * ts) / (1 - p);
            if (!Number.isFinite(candidate)) candidate = nowTs;
            t.start = Math.min(nowTs, Math.floor(candidate));
          }
          t.total0 = baseTotal(t);
          t.mb_plan = planMultiBar(Math.max(1000, t.total0), t.mb_bars||null, t.mb_ticks||null);
          changed = true;
        }
      }
    }));
    if (changed) await updateAndSaveTimers(null, { automatic: true });
  }

  function msOfDuration(d,h,m,s){ return ((+d||0)*86400 + (+h||0)*3600 + (+m||0)*60 + (+s||0)) * 1000; }

  function splitTime(t){
    if (t<0) t=0;
    const ms = Math.floor(t%1000);
    const totals = Math.floor(t/1000);
    const s = totals%60;
    const m = Math.floor(t/60000)%60;
    const h = Math.floor(t/3600000)%24;
    const d = Math.floor(t/86400000);
    return {d,h,m,s,ms,totals,totalm:Math.floor(t/60000), totalH:Math.floor(t/3600000), totalD:Math.floor(t/86400000)};
  }
  function fmtCustom(tmpl, S, name, timerObj=null){
    const map = { DD: S.d, HH: pad2(S.h), mm: pad2(S.m), ss: pad2(S.s), ms3: pad3(S.ms),
      totalD: S.totalD, totalH: S.totalH, totalm: S.totalm, totals: S.totals, name: name || "" };
    return tmpl.replace(/\{(\w+)(?::(\d+))?\}/g, (token, key, precision) => {
      if (key === "percent") return displayPercent(timerObj, percentageDigits(precision));
      if (Object.hasOwn(map, key)) return map[key];
      if (KNOWN_UNIT_CHOICES.includes(key) && key !== "custom") {
        return formatTimeParts(S, key, timerObj?.ms === "on", null, name, timerObj);
      }
      return token;
    });
  }

  function displayPercent(timer, digits) {
    return ((timer ? calculateProgress(timer) : 0) * 100).toFixed(digits);
  }

  function formatAutoClassic(S, showMs){
    const totalSeconds = S.totals;
    if (totalSeconds >= 3600){
      const H=Math.floor(totalSeconds/3600), M=Math.floor((totalSeconds%3600)/60), SS=totalSeconds%60;
      return H+":"+pad2(M)+":"+pad2(SS);
    }
    if (totalSeconds >= 60){
      const M=Math.floor(totalSeconds/60), SS=totalSeconds%60;
      return M+":"+pad2(SS);
    }
    return S.s + (showMs? "."+pad3(S.ms):"") + "s";
  }

  function formatAutoVerbose(S, showMs){
    if (S.d > 0){
      const parts = [`${S.d}d`];
      if (S.h > 0) parts.push(`${S.h}h`);
      if (S.m > 0) parts.push(`${S.m}m`);
      if (S.h === 0 && S.m === 0 && (S.s > 0 || showMs)){
        parts.push(S.s + (showMs ? "." + pad3(S.ms) : "") + "s");
      }
      return parts.join(" ");
    }
    if (S.h > 0){
      const parts = [`${S.h}h`];
      if (S.m > 0) parts.push(`${S.m}m`);
      if ((S.m === 0 || showMs) && (S.s > 0 || showMs)){
        parts.push(S.s + (showMs ? "." + pad3(S.ms) : "") + "s");
      }
      return parts.join(" ");
    }
    if (S.m > 0){
      const parts = [`${S.m}m`];
      if (S.s > 0 || showMs){
        parts.push(S.s + (showMs ? "." + pad3(S.ms) : "") + "s");
      }
      return parts.join(" ");
    }
    return S.s + (showMs? "."+pad3(S.ms):"") + "s";
  }

  function formatAutoByMode(S, showMs, mode){
    if (mode === "Standard") return formatAutoVerbose(S, showMs);
    return formatAutoClassic(S, showMs);
  }
  
  function fmt(t, units="auto", showMs=false, tmpl=null, name="", timerObj=null){
    return formatTimeParts(splitTime(t), units, showMs, tmpl, name, timerObj);
  }

  function formatTimeParts(S, units, showMs, tmpl, name, timerObj) {
    switch (units){
      case "d": return S.d + " day" + (S.d!==1?"s":"");
      case "dhm": { const parts=[]; if(S.d) parts.push(S.d+"d"); if(S.d||S.h) parts.push(S.h+"h"); parts.push(S.m+"m"); return parts.join(" "); }
      case "hms": return (S.d*24+S.h)+":"+pad2(S.m)+":"+pad2(S.s) + (showMs? "."+pad3(S.ms):"");
      case "ms":  return (S.d*24*60+S.h*60+S.m)+":"+pad2(S.s) + (showMs? "."+pad3(S.ms):"");
      case "s":   return (S.d*86400+S.h*3600+S.m*60+S.s) + (showMs? "."+pad3(S.ms):"") + "s";
      case "custom": return fmtCustom(tmpl || "{HH}:{mm}:{ss}", S, name, timerObj);
      case "autopct": {
        const mode = getAutoDisplayMode();
        return formatAutoByMode(S, showMs, mode) + " (" + displayPercent(timerObj, percentageDigits(timerObj?.percentDigits)) + "%)";
      }
      case "auto":
      default:{
        const mode = getAutoDisplayMode();
        return formatAutoByMode(S, showMs, mode);
      }
    }
  }

  const easings = { linear: x => x, easeOut: x => 1 - Math.pow(1-x, 2), easeInOut: x => x<.5 ? 2*x*x : 1 - Math.pow(-2*x+2,2)/2 };

  function timerLoopsEnabled(t){
    return !!(t && t.loopConfig && t.loopConfig.enabled && (t.mode === "duration" || t.mode === "datetime"));
  }

  function daysInMonth(year, month){
    return new Date(year, month + 1, 0).getDate();
  }

  function nthWeekdayOfMonth(year, month, weekday, ordinalKey){
    const ordinal = MONTHLY_ORDINAL_INDEX[ordinalKey] ?? 0;
    if (ordinal === -1){
      const lastDay = new Date(year, month + 1, 0);
      const diff = (lastDay.getDay() - weekday + 7) % 7;
      return lastDay.getDate() - diff;
    }
    const firstDay = new Date(year, month, 1);
    const diff = (weekday - firstDay.getDay() + 7) % 7;
    const day = 1 + diff + ordinal * 7;
    const maxDay = daysInMonth(year, month);
    if (day > maxDay){
      return nthWeekdayOfMonth(year, month, weekday, "last");
    }
    return day;
  }

  function addLoopInterval(previousTargetMs, config){
    const baseDate = new Date(Number(previousTargetMs));
    if (!Number.isFinite(baseDate.getTime())){
      const fallback = Number(previousTargetMs) || now();
      return fallback + Math.max(1, config.interval) * 86400000;
    }
    const hours = baseDate.getHours();
    const minutes = baseDate.getMinutes();
    const seconds = baseDate.getSeconds();
    const milliseconds = baseDate.getMilliseconds();
    let result;
    switch (config.unit){
      case "week": {
        const days = Array.isArray(config.weeklyDays) ? config.weeklyDays : [];
        const normalizedDays = Array.from(new Set(days
          .map(day => Number(day))
          .filter(num => Number.isFinite(num))
          .map(num => clamp(Math.round(num), 0, 6))
        )).sort((a, b) => a - b);
        const activeDays = normalizedDays.length ? normalizedDays : [baseDate.getDay()];
        const intervalWeeks = Math.max(1, Math.floor(Number(config.interval) || 1));
        let offsetRaw = Number(config.weekStartOffset);
        if (!Number.isFinite(offsetRaw)) offsetRaw = 0;
        let offset = Math.floor(offsetRaw);
        offset = ((offset % intervalWeeks) + intervalWeeks) % intervalWeeks;
        let anchorBase = normalizeWeekStartTimestamp(config.weekAnchorMs);
        if (!Number.isFinite(anchorBase)) {
          anchorBase = normalizeWeekStartTimestamp(baseDate);
        }
        const effectiveAnchor = Number.isFinite(anchorBase)
          ? anchorBase + offset * WEEK_MS
          : NaN;
        const daySet = new Set(activeDays);
        const candidate = new Date(baseDate);
        candidate.setDate(candidate.getDate() + 1);
        let guard = 0;
        let nextDate = null;
        while (guard < 512) {
          if (daySet.has(candidate.getDay())) {
            if (!Number.isFinite(effectiveAnchor) || intervalWeeks <= 1) {
              nextDate = new Date(candidate);
              break;
            }
            const weekStart = normalizeWeekStartTimestamp(candidate.getTime());
            if (Number.isFinite(weekStart)) {
              if (weekStart < effectiveAnchor) {
                const diff = Math.ceil((effectiveAnchor - weekStart) / WEEK_MS);
                candidate.setDate(candidate.getDate() + diff * 7);
                guard += diff;
                continue;
              }
              const diffWeeks = Math.floor((weekStart - effectiveAnchor) / WEEK_MS);
              if (diffWeeks % intervalWeeks === 0) {
                nextDate = new Date(candidate);
                break;
              }
              const weeksToAdd = intervalWeeks - (diffWeeks % intervalWeeks);
              candidate.setDate(candidate.getDate() + weeksToAdd * 7);
              guard += weeksToAdd;
              continue;
            }
          }
          candidate.setDate(candidate.getDate() + 1);
          guard++;
        }
        if (nextDate) {
          result = nextDate;
        } else {
          result = new Date(baseDate);
          result.setDate(result.getDate() + intervalWeeks * 7);
        }
        break;
      }
      case "month": {
        result = new Date(baseDate);
        result.setDate(1);
        result.setMonth(result.getMonth() + config.interval);
        if (config.monthlyMode === "weekday"){
          const targetDay = nthWeekdayOfMonth(result.getFullYear(), result.getMonth(), config.monthlyWeekday, config.monthlyOrdinal);
          result.setDate(targetDay);
        } else {
          const maxDay = daysInMonth(result.getFullYear(), result.getMonth());
          const targetDay = clamp(config.monthlyDay, 1, maxDay);
          result.setDate(targetDay);
        }
        break;
      }
      case "year": {
        result = new Date(baseDate);
        result.setFullYear(result.getFullYear() + config.interval);
        break;
      }
      case "shortterm": {
        const events = Array.isArray(config.events) ? config.events : [];
        const after = Number.isFinite(previousTargetMs) ? previousTargetMs + 1 : now();
        const next = findNextShortTermOccurrence(events, after);
        if (next && Number.isFinite(next.timestamp)) {
          return next.timestamp;
        }
        const fallback = Number(previousTargetMs) || now();
        return fallback + Math.max(1, config.interval || 1) * 86400000;
      }
      case "day":
      default: {
        result = new Date(baseDate);
        result.setDate(result.getDate() + config.interval);
        break;
      }
    }
    result.setHours(hours, minutes, seconds, milliseconds);
    return result.getTime();
  }

  function computeNextLoopTarget(t, config){
    const baseTarget = Number(t.targetMs) || now();
    if (config.unit === "shortterm") {
      const events = Array.isArray(config.events) ? config.events : [];
      const after = Math.max(now(), Number.isFinite(baseTarget) ? baseTarget + 1 : now());
      const next = findNextShortTermOccurrence(events, after);
      if (next && Number.isFinite(next.timestamp)) {
        return next.timestamp;
      }
      return (Number.isFinite(baseTarget) ? baseTarget : now()) + Math.max(1, config.interval || 1) * 86400000;
    }
    let candidate = addLoopInterval(baseTarget, config);
    const nowTs = now();
    let guard = 0;
    while (candidate <= nowTs && guard < 512){
      candidate = addLoopInterval(candidate, config);
      guard++;
    }
    if (candidate <= nowTs){
      return addLoopInterval(nowTs, config);
    }
    return candidate;
  }

  function loopStartTimestamp(config, nextTarget, previousTarget, total, nowTs) {
    if (config.startBehavior === "previousEnd") return previousTarget;
    if (config.startBehavior === "sameDuration") return nextTarget - Math.max(1, total);
    if (config.startBehavior === "custom") {
      const date = new Date(nextTarget);
      date.setDate(date.getDate() + config.startDayOffset);
      const time = config.startWeekdays[date.getDay()] || config.startTime;
      const [hour, minute] = time.split(":").map(Number);
      date.setHours(hour, minute, 0, 0);
      return date.getTime();
    }
    return nowTs;
  }

  function shortTermCustomStartSelected() {
    return isLoopsFeatureEnabled()
      && f.mode.value === "datetime" && f.loopEnabled.checked
      && f.loopUnit.value === "shortterm" && f.loopStartBehavior.value === "custom";
  }

  function invalidShortTermStart(config, reference) {
    for (const event of config.events) {
      const occurrences = event.type === "weekly"
        ? event.weekdays.map(day => nextOccurrenceForEvent({ ...event, weekdays: [day] }, reference))
        : [nextOccurrenceForEvent(event, reference)];
      if (occurrences.some(end => Number.isFinite(end)
        && loopStartTimestamp(config, end, 0, 0, reference) >= end)) return event;
    }
    return null;
  }

  function updateLoopStartFields() {
    $("#loopCustomStartFields").classList.toggle("invisible", f.loopStartBehavior.value !== "custom");
    const calendarStartControlsHidden = ["duration", "chance"].includes(f.mode.value) || shortTermCustomStartSelected();
    $("#startOverrideRow").classList.toggle("invisible", calendarStartControlsHidden);
    $("#startPctRow").classList.toggle("invisible", calendarStartControlsHidden);
  }

  function handleLoopRestart(t, total){
    if (!timerLoopsEnabled(t)) return false;
    const nowTs = now();
    const sanitized = sanitizeLoopConfig(t.loopConfig, t.mode, t.mode === "datetime" ? t.targetMs : null);
    t.loopConfig = sanitized;
    if (t.mode === "duration"){
      let duration = Number(t.duration || total);
      if (!Number.isFinite(duration) || duration <= 0){
        duration = Number(total) || 1000;
      }
      duration = Math.max(1, Math.round(duration));
      t.start = nowTs;
      t.duration = duration;
      t.total0 = duration;
    } else if (t.mode === "datetime"){
      const previousTarget = Number(t.targetMs);
      const nextTarget = computeNextLoopTarget(t, sanitized);
      if (!Number.isFinite(nextTarget)){
        return false;
      }
      let startMs = loopStartTimestamp(sanitized, nextTarget, previousTarget, total, nowTs);
      // Invalid imported custom schedules must not silently change their meaning.
      if (sanitized.startBehavior === "custom" && (!Number.isFinite(startMs) || startMs >= nextTarget)) return false;
      let totalMs = nextTarget - startMs;
      if (!Number.isFinite(totalMs) || totalMs <= 0){
        startMs = nowTs;
        totalMs = nextTarget - startMs;
        if (!Number.isFinite(totalMs) || totalMs <= 0){
          totalMs = Math.max(1000, Number(total) || 1000);
        }
      }
      t.targetMs = nextTarget;
      t.start = startMs;
      t.total0 = totalMs;
      delete t.startOverrideMs;
      delete t.startOverridePct;
    } else {
      return false;
    }
    t.loopCount = Math.max(0, Math.floor(Number(t.loopCount) || 0)) + 1;
    t.completed = false;
    t._prevRem = t.total0;
    t._firedMap = {};
    t._kMap = {};
    t.mb_plan = planMultiBar(Math.max(1000, t.total0), t.mb_bars||null, t.mb_ticks||null);
    delete t.paused;
    delete t.pausedAt;
    delete t.leftWhenPaused;
    return true;
  }

  function tone(freq=880, dur=0.2, vol=0.6){
    try{
      const ctx = new (window.AudioContext||window.webkitAudioContext)();
      const o=ctx.createOscillator(), g=ctx.createGain();
      o.type="sine"; o.frequency.value=freq; o.connect(g); g.connect(ctx.destination);
      const t=ctx.currentTime; g.gain.setValueAtTime(0.0001,t); g.gain.exponentialRampToValueAtTime(vol,t+0.01); g.gain.exponentialRampToValueAtTime(0.0001,t+dur);
      o.start(t); o.stop(t+dur+0.05);
      setTimeout(()=>ctx.close(), (dur+0.4)*1000);
    }catch(e){}
  }
  async function playDataUrl(dataUrl){ try{ const a=new Audio(dataUrl); a.volume=.85; await a.play(); }catch(e){} }
  function speak(text){ try{ const u=new SpeechSynthesisUtterance(text); speechSynthesis.speak(u);}catch(e){} }

  function baseTotal(t){ return (t.mode==="datetime" || t.mode==="smart") ? (t.targetMs - t.start) : t.duration; }
  function remainingMs(t){
    if (t.paused) return t.leftWhenPaused ?? 0;
    const target = (t.mode==="datetime" || t.mode==="smart") ? t.targetMs : (t.start + t.duration);
    return target - now();
  }
  function remainingForDisplay(t){ let rem = remainingMs(t); if (t.paused){ rem = Math.max(0, Math.ceil(rem/1000)*1000); } return rem; }
  function elapsedMs(t){ const total = t.total0 || baseTotal(t); return clamp(total - remainingMs(t), 0, total); }

  function calculateProgress(t){
    const total = t.total0 || baseTotal(t);
    if (total <= 0) return 1;
    const rem = Math.max(0, remainingMs(t));
    const elapsed = Math.max(0, total - rem);
    return total ? elapsed / total : 1;
  }

  function visualProgress(t){
    const raw = calculateProgress(t);
    const ease = easings[t.ease||"linear"] || easings.linear;
    return ease(raw);
  }

  function parseHexColor(hex){
    if (typeof hex !== "string") return null;
    const match = hex.trim().match(/^#?([0-9a-fA-F]{6})$/);
    if (!match) return null;
    const value = parseInt(match[1], 16);
    return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
  }
  function sanitizeRgb(rgb){
    const base = rgb || {};
    return {
      r: Math.min(255, Math.max(0, Math.round(base.r ?? 0))),
      g: Math.min(255, Math.max(0, Math.round(base.g ?? 0))),
      b: Math.min(255, Math.max(0, Math.round(base.b ?? 0)))
    };
  }
  function rgbToHex(rgb){
    const c = sanitizeRgb(rgb);
    return "#" + [c.r, c.g, c.b].map(v => v.toString(16).padStart(2, "0")).join("");
  }
  function rgbToCss(rgb){
    const c = sanitizeRgb(rgb);
    return `rgb(${c.r}, ${c.g}, ${c.b})`;
  }
  function rgbaString(rgb, alpha){
    const c = sanitizeRgb(rgb);
    const a = Math.min(1, Math.max(0, alpha));
    return `rgba(${c.r}, ${c.g}, ${c.b}, ${a})`;
  }
  function blendRgb(a, b, t){
    const start = sanitizeRgb(a);
    const end = sanitizeRgb(b);
    const p = clamp(typeof t === "number" ? t : 0, 0, 1);
    return {
      r: start.r + (end.r - start.r) * p,
      g: start.g + (end.g - start.g) * p,
      b: start.b + (end.b - start.b) * p
    };
  }
  function relativeLuminance(rgb){
    const c = sanitizeRgb(rgb);
    const toLinear = (value) => {
      const s = value / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    const r = toLinear(c.r);
    const g = toLinear(c.g);
    const b = toLinear(c.b);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  function accentFromRgb(rgb, extra={}){
    const safe = sanitizeRgb(rgb);
    const lum = relativeLuminance(safe);
    return {
      rgb: safe,
      hex: rgbToHex(safe),
      css: rgbToCss(safe),
      luminance: lum,
      isLight: lum > 0.55,
      ...extra
    };
  }
  function currentAccentColor(t, progressOverride=null){
    const baseFallback = {r:108, g:123, b:255};
    const startRgb = sanitizeRgb(parseHexColor(t?.color) || baseFallback);
    const progress = clamp(typeof progressOverride === "number" ? progressOverride : visualProgress(t), 0, 1);
    const treatAsColor = t?.style === "color" || t?.style === "pro";
    if (treatAsColor){
      const endRgb = sanitizeRgb(parseHexColor(t.color2) || startRgb);
      const mix = blendRgb(startRgb, endRgb, progress);
      return accentFromRgb(mix, {
        progress,
        startRgb,
        endRgb,
        startCss: rgbToCss(startRgb),
        endCss: rgbToCss(endRgb)
      });
    }
    return accentFromRgb(startRgb, {
      progress,
      startRgb,
      endRgb: startRgb,
      startCss: rgbToCss(startRgb),
      endCss: rgbToCss(startRgb)
    });
  }
  function gradientBackgroundForAccent(accent, angle=140){
    if (!accent) return "";
    const prog = clamp(accent.progress ?? 0, 0, 1);
    const start = accent.startRgb || accent.rgb;
    const end = accent.endRgb || accent.rgb;
    const towardsStart = blendRgb(accent.rgb, start, 1 - prog);
    const towardsEnd = blendRgb(accent.rgb, end, prog);
    const lightEdge = blendRgb(towardsStart, {r:255, g:255, b:255}, 0.18);
    const darkEdge = blendRgb(towardsEnd, {r:0, g:0, b:0}, 0.25);
    return `linear-gradient(${angle}deg, ${rgbToCss(lightEdge)} 0%, ${accent.css} 48%, ${rgbToCss(darkEdge)} 100%)`;
  }
  function updateCardVisuals(card, t, accent){
    if (!card || !accent) return;
    const dot = card.querySelector('[data-role="accent-dot"]');
    if (dot){
      dot.style.background = accent.hex;
      dot.style.boxShadow = `0 0 20px ${rgbaString(accent.rgb, 0.28)}`;
    }
    const subtitle = card.querySelector('.subtitle');
    const pill = card.querySelector('[data-role="accent-pill"]');
    const actions = card.querySelectorAll('.actions .action-btn');
    const flip = card.querySelector('.big .flip');
    const etaNote = card.querySelector('.footer-row .note');

    const colorLike = t.style === 'color' || t.style === 'pro';
    if (colorLike){
      card.classList.add('color-style');
      card.classList.toggle('color-style-light', accent.isLight);
      card.classList.toggle('color-style-dark', !accent.isLight);
      const gradient = gradientBackgroundForAccent(accent);
      card.style.background = gradient;
      card.style.borderColor = rgbaString(accent.rgb, accent.isLight ? 0.28 : 0.36);
      const textColor = accent.isLight ? '#05070b' : '#f7f8ff';
      const muted = accent.isLight ? 'rgba(0,0,0,0.62)' : 'rgba(255,255,255,0.78)';
      card.style.color = textColor;
      if (subtitle) subtitle.style.color = muted;
      if (etaNote) etaNote.style.color = muted;
      if (pill){
        pill.style.background = accent.isLight ? 'rgba(255,255,255,0.24)' : 'rgba(0,0,0,0.18)';
        pill.style.color = textColor;
        pill.style.borderColor = accent.isLight ? 'rgba(0,0,0,0.28)' : 'rgba(255,255,255,0.28)';
      }
      actions.forEach(btn => {
        btn.style.background = accent.isLight ? 'rgba(255,255,255,0.25)' : 'rgba(0,0,0,0.22)';
        btn.style.borderColor = accent.isLight ? 'rgba(0,0,0,0.14)' : 'rgba(255,255,255,0.18)';
        btn.style.color = textColor;
      });
      if (flip){
        flip.style.background = accent.isLight ? 'rgba(255,255,255,0.22)' : 'rgba(0,0,0,0.22)';
        flip.style.borderColor = accent.isLight ? 'rgba(0,0,0,0.12)' : 'rgba(255,255,255,0.12)';
      }
    } else {
      card.classList.remove('color-style', 'color-style-light', 'color-style-dark');
      card.style.background = '';
      card.style.borderColor = '';
      card.style.color = '';
      if (subtitle) subtitle.style.color = '';
      if (etaNote) etaNote.style.color = '';
      if (pill){
        pill.style.background = '';
        pill.style.color = accent.hex;
        pill.style.borderColor = rgbaString(accent.rgb, 0.45);
      }
      actions.forEach(btn => {
        btn.style.background = '';
        btn.style.borderColor = '';
        btn.style.color = '';
      });
      if (flip){
        flip.style.background = '';
        flip.style.borderColor = '';
      }
    }
  }

  function planMultiBar(totalMs, barsOverride=null, targetTicksPerBar=null){
    const S = Math.max(1, Math.round(totalMs/1000));
    const MINB=2, MAXB=5, MINT=8, MAXT=40, TARGET = clamp(targetTicksPerBar||20, MINT, MAXT);
    let best = null;
    function score(b, t){
      const P = Math.pow(t, b);
      const dt = totalMs / P;
      const tBias = Math.abs(t - TARGET) / TARGET;
      const dtBias = Math.abs(Math.log((dt||1)/1000));
      return tBias*0.7 + dtBias*0.3;
    }
    const barsCandidates = barsOverride? [clamp(barsOverride, MINB, MAXB)] : [2,3,4,5];
    for (const b of barsCandidates){
      let g = Math.round(Math.pow(S, 1/b));
      g = clamp(g, MINT, MAXT);
      for (let tt = clamp(g-6, MINT, MAXT); tt <= clamp(g+6, MINT, MAXT); tt++){
        const sc = score(b, tt);
        if (!best || sc < best.sc) best = {b, tt, sc};
      }
    }
    const bars = best.b;
    const ticks = Array(bars).fill(best.tt);
    const P = ticks.reduce((a,c)=>a*c,1);
    const dtMs = totalMs / P;
    return {bars, ticks, dtMs, product:P};
  }

  function parseLocalDateTime(value){
    if (!value) return null;
    const m = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (!m) return null;
    const [_, Y, M, D, h, mnt, s] = m;
    const dt = new Date(Number(Y), Number(M)-1, Number(D), Number(h), Number(mnt), Number(s||0), 0);
    return dt.getTime();
  }

  function pickTemplateName(tpl){
    const cands=[ tpl.style, `${tpl.style} • ${tpl.units}`, `${tpl.style} • ${tpl.triggers?.length||0} trig`,
      `${tpl.style} • ${tpl.units} • ${tpl.triggers?.length||0} • ${tpl.color}` ];
    for (const c of cands){ if (!templates.some(t=>t.name===c)) return c; }
    return `${tpl.style} • ${tpl.units} • ${Math.random().toString(36).slice(2,6)}`;
  }
  async function saveTemplateFromTimer(t){
    if (t.style === "wheel" && (!canUseChanceTimer(t) || !t.wheel)) return;
    if (t.style === "pro") ensureProSplitState(t);
    const tpl = { id:uid("tpl_"), mode:t.mode, duration:t.duration, targetMs:t.targetMs,
      startOverrideMs:t.startOverrideMs, startOverridePct:t.startOverridePct,
      smartMethod:t.smartMethod, smartUrl:t.smartUrl, loopConfig:t.loopConfig, style:t.style, color:t.color, color2:t.color2, units:t.units, stack:t.stack, percentDigits:t.percentDigits, format: resolveFormatForUnits(t.units, t.format),
      awakeFullscreen:t.awakeFullscreen, awakeBoard:t.awakeBoard, fullscreenPlacement:t.fullscreenPlacement,
      fullscreenText:t.fullscreenText, fullscreenControls:t.fullscreenControls,
      ring_thickness:t.ring_thickness, ease:t.ease, tick:t.tick, ms:t.ms, dotsCount:t.dotsCount, mb_bars:t.mb_bars, mb_ticks:t.mb_ticks, letters_n:t.letters_n, lettersSubanimation: normalizeSubanimation(t.lettersSubanimation),
      lettersSubanimationSettings: t.lettersSubanimationSettings,
      triggers:t.triggers, doneSoundDataUrl:t.doneSoundDataUrl, doneTts:t.doneTts, name: pickTemplateName(t) };
    if (t.style === "wheel") {
      const account = currentUser.id;
      const client = wheelClient ?? await loadWheelClient();
      if (currentUser?.id !== account || !canUseWheel()) return;
      tpl.wheel = client.templateFromTimer(t, account);
    }
    if (t.style === "pro"){
      tpl.splitStyles = [...(t.splitStyles||PRO_SPLIT_STYLES)];
      tpl.splitSettings = t.splitSettings ? JSON.parse(JSON.stringify(t.splitSettings)) : null;
    }
    templates.push(tpl); saveTemplates(); alert("Saved template: "+tpl.name);
  }

  function openTemplateMenu(){
    templateMenu.innerHTML="";
    if (!templates.length) templateMenu.textContent = "No templates yet.";
    const localIds = currentUser ? new Set(readStoredTemplates(TPL).map(template => template.id)) : new Set();
    templates.forEach((tpl, index)=>{
      const row=document.createElement("div"); row.className="template-item";
      const meta=`<div class='note'>${escapeHtml(tpl.style || tpl.fields?.f_style || "Custom")} • ${escapeHtml(tpl.units || tpl.fields?.f_units || "Optional fields")} • ${(tpl.triggers?.length||0)} trig</div>`;
      row.innerHTML=`<div style='display:flex;justify-content:space-between;gap:8px;align-items:center'><div>${escapeHtml(tpl.name)}</div><div><button class='btn' data-act='use'>Use</button> <button class='btn' data-act='edit'>Edit</button> <button class='btn' data-act='del'>Delete</button></div></div>${meta}`;
      row.querySelector("[data-act='use']").addEventListener("click", (e)=>{
        e.stopPropagation();
        if (tpl.style === "wheel") $("#templateLibrary").close();
        openEditor(null, tpl);
      });
      row.querySelector("[data-act='edit']").addEventListener("click", (e)=>{ e.stopPropagation(); openEditor(null, tpl, true); $("#dialogTitle").textContent = "Edit Template"; });
      if (tpl.style === "wheel" && !canUseWheel()) {
        for (const action of ["use", "edit"]) row.querySelector(`[data-act="${action}"]`).disabled = true;
        row.title = "Wheel templates require Owner or Beta Tester access.";
      }
      row.querySelector("[data-act='del']").addEventListener("click", (e)=>{ e.stopPropagation(); if(confirm("Delete template '"+tpl.name+"'?")){ templates = templates.filter(x=>x.id!==tpl.id); saveTemplates(); openTemplateMenu(); } });
      if (localIds.has(tpl.id)) {
        const syncCopy = Object.assign(document.createElement("button"), {
          type: "button", className: "btn", textContent: "Sync copy"
        });
        syncCopy.addEventListener("click", () => {
          if (!currentUser) return;
          templates.push({ ...structuredClone(tpl), id: uid("tpl_"), name: tpl.name + " copy" });
          saveTemplates();
          openTemplateMenu();
        });
        row.querySelector("[data-act='del']").before(syncCopy);
      }
      row.dataset.templateId = tpl.id;
      const handle = Object.assign(document.createElement("button"), { type: "button",
        className: "btn template-drag", textContent: "⠿" });
      handle.setAttribute("aria-label", `Reorder ${tpl.name}. Drag or use up and down arrow keys.`);
      handle.title = "Drag to reorder";
      handle.addEventListener("keydown", event => {
        const offset = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
        if (!offset) return;
        event.preventDefault();
        moveTemplate(tpl.id, index + offset);
      });
      handle.addEventListener("pointerdown", event => beginTemplateDrag(event, handle, row));
      row.prepend(handle);
      templateMenu.appendChild(row);
    });
    if (!$("#templateLibrary").open) $("#templateLibrary").showModal();
    if (tplBtn) tplBtn.setAttribute("aria-expanded", "true");
  }

  function toLocalDatetime(d){
    const yyyy=d.getFullYear(); const MM=("0"+(d.getMonth()+1)).slice(-2);
    const dd=("0"+d.getDate()).slice(-2); const hh=("0"+d.getHours()).slice(-2); const mm=("0"+d.getMinutes()).slice(-2);
    return `${yyyy}-${MM}-${dd}T${hh}:${mm}`;
  }

  function trRow(entry){
    const row=document.createElement("div"); row.className="tr-row"; row.dataset.id = entry.id || uid("tr_");
    row.innerHTML=`
      <div class="field-row">
        <div class="field">
          <label>Type</label>
          <select class="tr-type">
            <option value="percent">Percent left</option>
            <option value="time">Time left</option>
            <option value="interval">Interval (elapsed multiples)</option>
          </select>
        </div>
        <div class="field">
          <label>Value</label>
          <input class="tr-value" type="text" placeholder="e.g., 25 or 05:00 or every 10s" />
          <div class="note tr-hint">Percent 0–100 • Time mm:ss / hh:mm:ss • Interval seconds</div>
        </div>
      </div>
      <div class="field-row">
        <div class="field">
          <label>Action</label>
          <select class="tr-action">
            <option value="sound">Play sound</option>
            <option value="tts">Speak (TTS)</option>
          </select>
        </div>
        <div class="field"><input class="tr-tts invisible" type="text" placeholder="Message (e.g., {left} left)"></div>
        <div class="field"><input class="tr-sound invisible" type="file" accept="audio/*"></div>
        <div class="field"><button type="button" class="btn tr-remove">Delete</button></div>
      </div>`;
    for (const suffix of ["type", "value", "action", "tts", "sound"]) {
      const control = row.querySelector(`.tr-${suffix}`);
      if (!control) continue;
      control.id = `${uid("trigger_")}_${suffix}`;
      const label = control.closest(".field")?.querySelector("label");
      if (label && !label.htmlFor) label.htmlFor = control.id;
      else if (suffix === "sound" || suffix === "tts") control.setAttribute("aria-label", suffix === "sound" ? "Trigger sound" : "Text to speak");
    }
    const selType=row.querySelector(".tr-type"); const inputVal=row.querySelector(".tr-value"); const selAction=row.querySelector(".tr-action");
    const inputTts=row.querySelector(".tr-tts"); const inputSound=row.querySelector(".tr-sound");
    selType.value = entry.type||"percent"; selAction.value = entry.action||"tts";
    if (entry.type==="time") inputVal.value = entry.valueTimeStr || (entry.valueTime!=null?String(entry.valueTime):"");
    else if (entry.type==="percent") inputVal.value = entry.valuePercent!=null? String(entry.valuePercent):"";
    else if (entry.type==="interval") inputVal.value = entry.intervalSec!=null? String(entry.intervalSec):"";
    inputTts.value = entry.ttsTemplate || "";
    function updateActionUI(){ const act=selAction.value; inputTts.classList.toggle("invisible", act!=="tts"); inputSound.classList.toggle("invisible", act!=="sound"); }
    function updateTypeUI(){ const t=selType.value; const hint=row.querySelector(".tr-hint"); if (t==="percent") hint.textContent="Fire once when percent left crosses below value"; if (t==="time") hint.textContent="Fire once when time left crosses below value"; if (t==="interval") hint.textContent="Fire every N seconds, aligned to elapsed multiples"; }
    updateActionUI(); updateTypeUI(); selAction.addEventListener("change", updateActionUI); selType.addEventListener("change", updateTypeUI);
    row.querySelector(".tr-remove").addEventListener("click", ()=> row.remove());
    return row;
  }
  function renderTrList(entries){ $("#trList").innerHTML=""; (entries||[]).forEach(e=> $("#trList").appendChild(trRow(e))); }
  function collectTrEntries(existingMap){
    const rows = $$(".tr-row", $("#trList"));
    const promises = rows.map(row => new Promise((resolve, reject)=>{
      const id=row.dataset.id; const type=row.querySelector(".tr-type").value; const rawVal=row.querySelector(".tr-value").value.trim();
      const action=row.querySelector(".tr-action").value; const ttsTemplate=row.querySelector(".tr-tts").value; const fileInput=row.querySelector(".tr-sound");
      let soundDataUrl = existingMap.get(id)?.soundDataUrl || null;
      if (fileInput.files && fileInput.files[0]){
        const r=new FileReader(); r.onload=()=> resolve(pack(r.result)); r.onerror=reject; r.readAsDataURL(fileInput.files[0]);
      } else resolve(pack(soundDataUrl));
      function pack(dataUrl){ return { id, type, valuePercent:type==="percent"?parseFloat(rawVal):null, valueTime:type==="time"?parseTimeStr(rawVal):null, valueTimeStr:type==="time"?rawVal:null, intervalSec:type==="interval"?Math.max(1,Math.floor(parseFloat(rawVal)||0)):null, action, ttsTemplate, soundDataUrl:dataUrl, align:"elapsed" }; }
    }));
    return Promise.all(promises);
  }
  function parseTimeStr(str){
    const seg=(str||"").split(":").map(s=>s.trim()).map(Number);
    if(seg.some(n=>Number.isNaN(n))) return null;
    if(seg.length===2) return seg[0]*60+seg[1];
    if(seg.length===3) return seg[0]*3600+seg[1]*60+seg[2];
    return null;
  }
  function crossedPct(prevE, nowE, total, targetPct){ const prevLeft=(1-(prevE/total))*100, nowLeft=(1-(nowE/total))*100; return prevLeft>=targetPct && nowLeft<targetPct; }
  function crossedTime(prevRem, rem, targetSec){ const prevS=Math.ceil(prevRem/1000), nowS=Math.ceil(rem/1000); return prevS>=targetSec && nowS<targetSec; }
  function fillTokens(tmpl, rem, total, t){
    const template = t.units === "custom" ? resolveCustomFormatValue(t.format) : null;
    const left = fmt(rem, t.units, t.ms==='on', template, t.name, t);
    const elapsed = fmt(Math.max(0,total-rem), t.units,false,template,t.name, t);
    return (tmpl||"{left} remaining").replaceAll("{left}", left).replaceAll("{elapsed}", elapsed).replaceAll("{name}", t.name||"");
  }
  function fireAction(t,tr,rem,total){ if(tr.action==="sound"){ if(tr.soundDataUrl) playDataUrl(tr.soundDataUrl); else tone(660,.18); } else { speak(fillTokens(tr.ttsTemplate, rem, total, t)); } }
  
  function updateLettersPreview(){
    try{
      let dur;
      if (f.mode.value === "duration"){
        dur = msOfDuration(f.days.value, f.hours.value, f.minutes.value, f.seconds.value);
      } else {
        if (!f.when.value){ f.lettersPreview.textContent = `Frames: — • Frame length: —`; return; }
        const targetMs = parseLocalDateTime(f.when.value);
        if (targetMs === null){ f.lettersPreview.textContent = `Frames: — • Frame length: —`; return; }
        const nowTs = Date.now();
        let startMs = nowTs;
        if (f.startWhen.value){
          const parsedStart = parseLocalDateTime(f.startWhen.value);
          if (parsedStart !== null) startMs = parsedStart;
        } else if (f.startPct.value && f.startPct.value.trim() !== ""){
          const pRaw = parseFloat(f.startPct.value);
          const p = isNaN(pRaw) ? 0 : clamp(pRaw/100, 0, 0.9999);
          let candidate = (nowTs - p * targetMs) / (1 - p);
          if (Number.isFinite(candidate)) startMs = Math.min(nowTs, Math.floor(candidate));
        }
        dur = Math.max(1000, targetMs - startMs);
      }
      const n = f.letters_n.value ? Math.max(1, Math.min(7, +f.letters_n.value)) : null;
      const plan = planLetters(dur, n);
      const frames = Math.pow(26, plan.n) - 1;
      f.lettersPreview.textContent = `Frames: ${frames.toLocaleString()} • Frame length: ${(plan.frameMs/1000).toFixed(2)}s • Letters: ${plan.n}`;
    }catch(e){ /* silent */ }
  }
  
  function updateStyleUI(){
    const row = document.getElementById('lettersSettings');
    const subanimation = $("#lettersSubanimationSettings");
    const color2Row = document.getElementById('color2Field');
    const styleVal = f.style ? f.style.value : 'bar';
    const wheelAllowed = canUseWheel();
    const wheelSelected = styleVal === "wheel";
    const showChance = wheelSelected && wheelAllowed;
    $("#wheelEditor").hidden = $("#wheelVisuals").hidden = $("#chanceAnimationField").hidden = !showChance;
    $("#normalAnimationField").hidden = showChance;
    $("#timerTriggers").hidden = $("#timerCompletion").hidden = wheelSelected && !editingTemplate;
    $("#timerStackOptions").hidden = styleVal !== "multibar";
    timerStackEditor.refresh();
    const applicable = {
      f_mb_bars: ["pro"], f_mb_ticks: ["pro"],
      f_ring_thickness: ["ring"], f_ease: ["bar", "ring", "pie", "color", "pro"],
      f_tick: KNOWN_ANIMATION_STYLES, f_ms: KNOWN_ANIMATION_STYLES,
      f_color: KNOWN_ANIMATION_STYLES, f_units: KNOWN_ANIMATION_STYLES
    };
    for (const field of $$("[data-visual-field]")) {
      field.hidden = !applicable[field.dataset.visualField].includes(styleVal);
    }
    customFormatRow.classList.toggle("invisible", wheelSelected || f.units.value !== "custom");
    $("#percentDigitsRow").hidden = !editingTemplate && (wheelSelected || f.units.value !== "autopct");
    $("#formatSettings").hidden = !editingTemplate && (wheelSelected || !["custom", "autopct"].includes(f.units.value));
    if (wheelSelected && wheelAllowed && $("#wheelEditor").dataset.open !== "true") {
      $("#wheelEditor").dataset.open = "true";
      $("#wheelAnimationType").disabled = true;
      $("#wheelAnimationType").value = "wheel";
      wheelPreparation = prepareWheelEditor(timers.find(timer => timer.id === editId)).catch(error => {
        $("#wheelEditorStatus").textContent = error.message;
      });
    } else if (!wheelSelected) delete $("#wheelEditor").dataset.open;
    const isPro = styleVal === 'pro';
    const isLetters = styleVal === 'letters' || isPro;
    const isColor = styleVal === 'color' || isPro;
    subanimation.classList.toggle('invisible', !isLetters);
    if (row) row.classList.toggle('invisible', !isLetters);
    if (color2Row) color2Row.classList.toggle('invisible', !isColor);
    if (isColor && f.color2 && (!f.color2.value || f.color2.value.trim() === '')){
      f.color2.value = f.color?.value || '#6c7bff';
    }
    if (isLetters) updateLettersPreview();
  }

  f.lettersSubanimation.addEventListener("change", updateStyleUI);

  const STACK_DEPTH_LIMIT = 5;
  const STACK_ITEM_LIMIT = 12;
  let animationEditorId = 0;

  function createStackEditor(container, picker, depth) {
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Stack settings";
    const editorId = `stack-${++animationEditorId}`;
    function field(name, title, input) {
      const label = document.createElement("label");
      input.id = `${editorId}-${name}`;
      label.htmlFor = input.id;
      label.textContent = title;
      const row = document.createElement("div");
      row.className = "field";
      row.append(label, input);
      details.append(row);
      return input;
    }
    details.append(summary);
    const layout = field("layout", "Layout", document.createElement("select"));
    layout.append(new Option("Vertical", "vertical"), new Option("Horizontal", "horizontal"),
      new Option("Grid", "grid"), new Option("Original segmented bars", "legacy"));
    const count = field("count", "Animation count", document.createElement("input"));
    count.type = "number";
    count.min = 1;
    count.max = STACK_ITEM_LIMIT;
    const columns = field("columns", "Grid columns", document.createElement("input"));
    columns.type = "number";
    columns.min = 1;
    columns.max = STACK_ITEM_LIMIT;
    const gap = field("gap", "Gap (px)", document.createElement("input"));
    gap.type = "number";
    gap.min = 0;
    gap.max = 40;
    const legacyBars = field("bars", "Bars count (2–5)", f.mb_bars.cloneNode(true));
    const legacyTicks = field("ticks", "Target ticks per bar (8–40)", f.mb_ticks.cloneNode(true));
    const panels = document.createElement("div");
    details.append(panels);
    container.append(details);
    let entries = [];
    let defaults = {};

    function addPanel(entry, index) {
      const panel = document.createElement("details");
      const title = document.createElement("summary");
      const select = f.style.cloneNode(true);
      select.id = `${editorId}-animation-${index + 1}`;
      select.setAttribute("aria-label", `Animation ${index + 1} style`);
      for (const option of [...select.options]) {
        option.hidden = option.disabled = false;
        if (option.value === "wheel" ||
          (option.value === "multibar" && depth >= STACK_DEPTH_LIMIT - 1)) option.remove();
      }
      select.value = entry?.style || "bar";
      if (!select.value) select.value = "bar";
      const settings = document.createElement("div");
      settings.id = select.id + "-settings";
      panel.append(title, select, settings);
      panels.append(panel);
      const updateTitle = () => { title.textContent = `Animation ${index + 1} · ${select.selectedOptions[0].textContent}`; };
      updateTitle();
      select.addEventListener("change", updateTitle);
      const editor = createSubanimationEditor(settings, select, true, depth + 1);
      editor.load(entry?.settings, defaults);
      return { panel, read: () => ({ style: select.value, settings: editor.read() }) };
    }

    function refresh() {
      details.hidden = picker.value !== "multibar";
      if (details.hidden) return;
      const legacy = layout.value === "legacy";
      count.parentElement.hidden = gap.parentElement.hidden = panels.hidden = legacy;
      columns.parentElement.hidden = layout.value !== "grid";
      legacyBars.parentElement.hidden = legacyTicks.parentElement.hidden = !legacy;
      if (legacy) return;
      const target = clamp(Math.trunc(Number(count.value) || 1), 1, STACK_ITEM_LIMIT);
      count.value = target;
      while (entries.length < target) entries.push(addPanel(null, entries.length));
      entries.forEach(({ panel }, index) => { panel.hidden = index >= target; });
    }
    count.onchange = layout.onchange = refresh;
    return {
      refresh,
      load(stack, appearance) {
        defaults = appearance;
        panels.replaceChildren();
        entries = [];
        layout.value = ["vertical", "horizontal", "grid"].includes(stack?.layout) ? stack.layout : "legacy";
        count.value = clamp(stack?.items?.length || 2, 1, STACK_ITEM_LIMIT);
        columns.value = stack?.columns ?? 2;
        gap.value = stack?.gap ?? 8;
        legacyBars.value = appearance.mb_bars ?? "";
        legacyTicks.value = appearance.mb_ticks ?? "";
        if (layout.value !== "legacy" && Array.isArray(stack.items)) {
          entries = stack.items.slice(0, STACK_ITEM_LIMIT).map(addPanel);
        }
        details.open = false;
        refresh();
      },
      read() {
        if (layout.value === "legacy") return {
          stack: null,
          mb_bars: legacyBars.value === "" ? null : clamp(+legacyBars.value, 2, 5),
          mb_ticks: legacyTicks.value === "" ? null : clamp(+legacyTicks.value, 8, 40)
        };
        refresh();
        return { stack: { layout: layout.value,
          columns: clamp(Math.trunc(+columns.value), 1, STACK_ITEM_LIMIT),
          gap: clamp(Math.trunc(+gap.value), 0, 40),
          items: entries.slice(0, +count.value).map(entry => entry.read()) } };
      }
    };
  }

  function createSubanimationEditor(container, picker, allowLetters = false, depth = 0) {
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    details.append(summary);
    container.append(details);
    const fields = {};
    let stackEditor;
    let currentSettings;
    let currentDefaults;
    function addField(key, source, label) {
      const row = document.createElement("div");
      row.className = "field";
      const title = document.createElement("label");
      const input = source.cloneNode(true);
      input.id = `${container.id}-${key}`;
      title.htmlFor = input.id;
      title.textContent = label;
      row.append(title, input);
      details.append(row);
      fields[key] = input;
      return row;
    }

    const customColors = document.createElement("input");
    customColors.type = "checkbox";
    const colorToggle = document.createElement("label");
    colorToggle.append(customColors, " Use custom colors");
    details.append(colorToggle);
    const primary = addField("color", f.color, "Primary color");
    const secondary = addField("color2", f.color2, "Secondary color");
    const ring = addField("ring_thickness", f.ring_thickness, "Ring thickness (px)");
    const bars = addField("mb_bars", f.mb_bars, "Bars count (2–5)");
    const ticks = addField("mb_ticks", f.mb_ticks, "Target ticks per bar (8–40)");
    const easing = addField("ease", f.ease, "Progress easing");
    let letters, betweenLetters, nested;
    if (allowLetters) {
      letters = addField("letters_n", f.letters_n, "Letters (count)");
      betweenLetters = addField("lettersSubanimation", f.lettersSubanimation, "Progress between letters");
      const nestedContainer = document.createElement("div");
      nestedContainer.id = `${container.id}-betweenLetters`;
      nestedContainer.className = "subanimation-options";
      betweenLetters.append(nestedContainer);
      if (depth < STACK_DEPTH_LIMIT) nested = createSubanimationEditor(nestedContainer, fields.lettersSubanimation, false, depth + 1);
      else fields.lettersSubanimation.querySelector('option[value="multibar"]').remove();
    }

    function refresh() {
      const style = picker.value;
      const hasLetters = style === "letters" || style === "pro";
      const styleName = picker.selectedOptions[0]?.textContent;
      summary.textContent = style === "multibar" ? "Stack colors" : `${styleName} settings`;
      details.hidden = style === "none";
      primary.hidden = !customColors.checked;
      secondary.hidden = !customColors.checked || !["color", "pro"].includes(style);
      ring.hidden = style !== "ring";
      bars.hidden = ticks.hidden = style !== "pro";
      if (style === "multibar" && !stackEditor && depth < STACK_DEPTH_LIMIT) {
        stackEditor = createStackEditor(container, picker, depth);
        stackEditor.load(currentSettings?.stack, currentSettings || currentDefaults || {});
      }
      stackEditor?.refresh();
      easing.hidden = !["bar", "ring", "pie", "color", "pro"].includes(style);
      if (letters) letters.hidden = betweenLetters.hidden = !hasLetters;
    }
    customColors.addEventListener("change", refresh);
    picker.addEventListener("change", refresh);

    return {
      load(settings, defaults) {
        currentSettings = settings;
        currentDefaults = defaults;
        stackEditor?.load(settings?.stack, settings || defaults);
        customColors.checked = !!settings?.color;
        fields.color.value = settings?.color ?? defaults.color ?? "#6c7bff";
        fields.color2.value = settings?.color2 ?? defaults.color2 ?? fields.color.value;
        fields.ring_thickness.value = settings?.ring_thickness ?? defaults.ring_thickness ?? 5;
        for (const key of ["mb_bars", "mb_ticks"]) {
          fields[key].value = (settings ? settings[key] : defaults[key]) ?? "";
        }
        fields.ease.value = settings?.ease ?? "linear";
        if (letters) {
          fields.letters_n.value = settings?.letters_n ?? "";
          fields.lettersSubanimation.value = normalizeSubanimation(settings?.lettersSubanimation ?? defaults.lettersSubanimation);
          if (!fields.lettersSubanimation.value) fields.lettersSubanimation.value = "bar";
          nested?.load(settings?.lettersSubanimationSettings, { color: fields.color.value, color2: fields.color2.value });
        }
        details.open = false;
        refresh();
      },
      read() {
        const result = {};
        if (customColors.checked) {
          result.color = fields.color.value;
          if (["color", "pro"].includes(picker.value)) result.color2 = fields.color2.value;
        }
        for (const key of ["ring_thickness", "mb_bars", "mb_ticks", "letters_n"]) {
          const input = fields[key];
          if (input) result[key] = input.value === "" ? null : clamp(Math.round(+input.value), +input.min, +input.max);
        }
        result.ease = fields.ease.value;
        if (letters) {
          result.lettersSubanimation = fields.lettersSubanimation.value;
          result.lettersSubanimationSettings = nested?.read();
        }
        if (picker.value === "multibar" && stackEditor) Object.assign(result, stackEditor.read());
        return result;
      }
    };
  }

  const timerStackEditor = createStackEditor($("#timerStackOptions"), f.style, 0);
  const wheelCountdownPicker = $("#wheelCountdown");
  const wheelCountdownEditor = createSubanimationEditor($("#wheelCountdownOptions"), wheelCountdownPicker, true);
  const lettersSubanimationEditor = createSubanimationEditor($("#lettersSubanimationOptions"), f.lettersSubanimation);
  function loadWheelCountdown(settings) {
    const section = $("#wheelOddsTransitionSection");
    section.hidden = !userPreferences.wheelOddsOverrides;
    section.open = false;
    $("#wheelOddsTransition").value = ["smooth", "instant"].includes(settings?.oddsTransition)
      ? settings.oddsTransition : "";

    wheelCountdownPicker.value = settings?.countdown || "bar";
    if (!wheelCountdownPicker.value) wheelCountdownPicker.value = "bar";
    wheelCountdownEditor.load(settings?.countdownSettings, {
      color: f.color.value, color2: f.color2.value, lettersSubanimation: settings ? "none" : "bar"
    });
  }

  let hasTimerFullscreenOverride = false;

  function readTimerFullscreenOverride() {
    return hasTimerFullscreenOverride ? readFullscreenControls($("#timerFullscreenControls")) : null;
  }

  const templateValueFields = new Map($$("input[id], select[id], textarea[id]", editor)
    .filter(input => !["button", "file", "password", "range"].includes(input.type) &&
      (input.id.startsWith("f_") || input.id.startsWith("wheel") ||
        ["percentDigits", "fullscreenPlacement", "fullscreenText", "timerAwakeFullscreen", "timerAwakeBoard"].includes(input.id)) &&
      !["f_name", "wheelTemporary"].includes(input.id))
    .map(input => [input.id, input]));
  const templateExtras = {
    triggers: "Triggers",
    doneSoundDataUrl: "Completion sound",
    stack: "Stack layout and animations",
    lettersSubanimationSettings: "Letters subanimation settings",
    countdownSettings: "Wheel subanimation settings",
    fullscreenControls: "Full-screen controls",
    shortTermEvents: "Short-term events",
    weeklyDays: "Weekly repeat days"
  };

  function showTemplateFieldList(template) {
    const section = $("#templateFields");
    section.hidden = !editingTemplate;
    section.open = editingTemplate;
    const included = template?.fields || {};
    const legacyKeys = { f_units: "units", f_style: "style", f_format: "format", f_doneTts: "doneTts",
      wheelCountdown: "countdown", wheelCutoff: "cutoffAfter", wheelForecast: "model",
      f_days: "duration", f_hours: "duration", f_minutes: "duration", f_seconds: "duration",
      f_when: "targetMs", f_startWhen: "startOverrideMs", f_startPct: "startOverridePct" };
    const hasLegacyField = key => {
      if (!template?.id || template.fields) return false;
      const property = legacyKeys[key] || (key.startsWith("f_") ? key.slice(2) : key);
      return template[property] !== undefined || Object.hasOwn(template.wheel || {}, property) ||
        (key === "f_mode" && template.style === "wheel");
    };
    const checks = [...templateValueFields].map(([key, input]) => [
      key, input.labels?.[0]?.textContent.trim() || input.getAttribute("aria-label") || key
    ]).concat(Object.entries(templateExtras));
    $("#templateFieldList").replaceChildren(...checks.map(([key, name]) => {
      const label = document.createElement("label");
      const check = Object.assign(document.createElement("input"), {
        type: "checkbox", value: key, checked: Object.hasOwn(included, key) || hasLegacyField(key),
        defaultChecked: Object.hasOwn(included, key) || hasLegacyField(key)
      });
      if (key === "wheelLabel") check.onchange = () => {
        if (check.checked && f.style.value === "wheel" && $("#wheelTriggerType").value === "gmail" &&
          WHEEL_ROLES.has(getCurrentRole().toLowerCase())) wheelEditor?.loadLabels();
      };
      label.append(check, " " + name);
      return label;
    }));
  }

  function loadOptionalTemplateFields(template, { wheelOnly = false } = {}) {
    if (!template?.fields) return;
    const { fields } = template;
    const wheelField = key => key.startsWith("wheel") || key === "countdownSettings";
    for (const [key, value] of Object.entries(fields)) {
      if (wheelField(key) !== wheelOnly) continue;
      const input = templateValueFields.get(key);
      if (!input || (key === "f_mode" && value === "chance" && !canUseWheel()) ||
        (key === "wheelTriggerType" && value === "gmail" && !WHEEL_ROLES.has(getCurrentRole().toLowerCase()))) continue;
      if (input.type === "checkbox") input.checked = value === true;
      else input.value = value;
    }
    if (wheelOnly) {
      if (Object.hasOwn(fields, "countdownSettings")) {
        wheelCountdownEditor.load(fields.countdownSettings, { color: f.color.value, color2: f.color2.value });
      }
      for (const id of ["wheelTriggerType", "wheelRssAi", "wheelCountdown"]) $("#" + id).dispatchEvent(new Event("change"));
      if (Object.hasOwn(fields, "wheelLabel") && $("#wheelTriggerType").value === "gmail" &&
        WHEEL_ROLES.has(getCurrentRole().toLowerCase())) wheelEditor?.loadLabels(fields.wheelLabel);
      return;
    }
    if (!Object.hasOwn(fields, "f_mode") && fields.f_style === "wheel" && canUseWheel()) f.mode.value = "chance";
    if (Object.hasOwn(fields, "stack")) timerStackEditor.load(fields.stack, fields);
    if (Object.hasOwn(fields, "lettersSubanimationSettings")) lettersSubanimationEditor.load(fields.lettersSubanimationSettings, {});
    if (Object.hasOwn(fields, "fullscreenControls")) {
      hasTimerFullscreenOverride = Array.isArray(fields.fullscreenControls);
      fillFullscreenControls($("#timerFullscreenControls"), effectiveFullscreenControls(fields));
    }
    if (Object.hasOwn(fields, "shortTermEvents")) shortTermEventsDraft = cloneShortTermEvents(fields.shortTermEvents);
    if (Object.hasOwn(fields, "weeklyDays")) {
      for (const input of $$("input", f.loopWeeklyDays)) input.checked = fields.weeklyDays.includes(input.value);
    }
    if (Object.hasOwn(fields, "triggers") || Object.hasOwn(fields, "doneSoundDataUrl")) {
      templateAlertSource = { ...fields,
        triggers: fields.triggers ?? timers.find(timer => timer.id === editId)?.triggers,
        doneSoundDataUrl: Object.hasOwn(fields, "doneSoundDataUrl") ? fields.doneSoundDataUrl :
          timers.find(timer => timer.id === editId)?.doneSoundDataUrl };
      if (Object.hasOwn(fields, "triggers")) renderTrList(fields.triggers);
      if (Object.hasOwn(fields, "doneSoundDataUrl")) f.doneSound.value = "";
    }
    if (["f_units", "f_format", "percentDigits"].some(key => Object.hasOwn(fields, key))) {
      loadTimerFormat({ units: f.units.value, format: f.format.value, percentDigits: $("#percentDigits").value });
    }
    f.mode.dispatchEvent(new Event("change"));
    f.lettersSubanimation.dispatchEvent(new Event("change"));
    updateLoopingMonthlyModeFields();
    updateShortTermSummary();
    previewFullscreenLayout();
  }

  async function saveOptionalTemplate(update) {
    if (update && !templateStillCurrent()) return;
    const included = new Set($$("#templateFieldList input:checked").map(input => input.value));
    const fields = {};
    for (const [key, input] of templateValueFields) {
      if (included.has(key)) fields[key] = input.type === "checkbox" ? input.checked : input.value;
    }
    if (included.has("stack")) fields.stack = timerStackEditor.read().stack ?? null;
    if (included.has("lettersSubanimationSettings")) fields.lettersSubanimationSettings = lettersSubanimationEditor.read();
    if (included.has("countdownSettings")) fields.countdownSettings = wheelCountdownEditor.read();
    if (included.has("fullscreenControls")) fields.fullscreenControls = readTimerFullscreenOverride();
    if (included.has("shortTermEvents")) fields.shortTermEvents = cloneShortTermEvents(shortTermEventsDraft);
    if (included.has("weeklyDays")) fields.weeklyDays = $$("input:checked", f.loopWeeklyDays).map(input => input.value);
    if (included.has("triggers")) fields.triggers = await collectTrEntries(
      new Map(((templateAlertSource || editorSourceTemplate)?.triggers || []).map(trigger => [trigger.id, trigger])));
    if (included.has("doneSoundDataUrl")) {
      fields.doneSoundDataUrl = (templateAlertSource || editorSourceTemplate)?.doneSoundDataUrl ?? null;
      if (f.doneSound.files[0]) fields.doneSoundDataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(f.doneSound.files[0]);
      });
    }
    const id = (update && editorSourceTemplate.id) || uid("tpl_");
    const name = f.name.value.trim() || "Template";
    const record = { id, name: !update && name === editorSourceTemplate.name ? name + " copy" : name, fields };
    if (templates.some(item => item.id === id)) templates = templates.map(item => item.id === id ? record : item);
    else templates.push(record);
    saveTemplates();
    editor.close();
    openTemplateMenu();
  }

  function openEditor(id=null, template=null, editTemplate=false){
    if (template?.style === "wheel" && !canUseChanceTimer(template)) return;
    delete $("#wheelEditor").dataset.open;
    const chanceOption = f.mode.querySelector('option[value="chance"]');
    chanceOption.hidden = chanceOption.disabled = !canUseWheel();
    editorSourceTemplate = template || templates.find(item => item.id === timers.find(timer => timer.id === id)?.sourceTemplateId);
    editingTemplate = editTemplate;
    $("#timerAutoDeleteField").hidden = editTemplate;
    editor.classList.toggle("editing-template", editTemplate);
    editor.classList.toggle("editing-legacy-wheel-template", editTemplate && !!template?.wheel);
    showTemplateFieldList(template);
    f.doneSound.value = "";
    $("#editorNameLabel").textContent = editTemplate ? "Template name" : "Name";
    $("#saveTplBtn").hidden = editTemplate;
    $("#saveTplCopy").hidden = !editTemplate;
    $("#saveBtn").textContent = editTemplate ? "Update template" : "Save";
    const templateStatus = $("#templateEditorStatus");
    templateStatus.hidden = !editorSourceTemplate;
    templateStatus.textContent = editTemplate ? "Changes here apply to this template. Timers you already created keep their setup." : editorSourceTemplate ? `Template · ${editorSourceTemplate.name}` : "";

    $("#dialogTitle").textContent = id ? "Edit Timer" : (template ? "New from Template" : "New Timer");
    editId = id;
    templateAlertSource = null;
    templateAppearanceSource = null;
    $("#timerApplyOpen").hidden = !id || !templates.length;
    $("#timerTemplateStaged").hidden = true;
    f.doneSound.value = "";
    checkedSmartDeadline = null;
    $("#smartDeadlineResult").textContent = "Check the current deadline for this market URL.";
    const draftStyle = template?.style || getDefaultTimerStyle();
    const draftUnits = template?.units || getDefaultTimerUnits();
    const draft = id ? timers.find(x=>x.id===id) : {
      id: uid("t_"), name:"", mode:template?.mode || "duration", duration:template?.duration, targetMs:template?.targetMs,
      startOverrideMs:template?.startOverrideMs, startOverridePct:template?.startOverridePct,
      style: draftStyle, color: template?.color || "#6c7bff",
      color2: template?.color2 || template?.color || "#6c7bff",
      wheel: template?.wheel,
      awakeFullscreen: template?.awakeFullscreen,
      awakeBoard: template?.awakeBoard,
      fullscreenPlacement: template?.fullscreenPlacement,
      fullscreenText: template?.fullscreenText,
      fullscreenControls: template?.fullscreenControls ?? null,
      units: draftUnits, percentDigits: template?.percentDigits,
      format: template?.format || (draftUnits === "custom" ? getDefaultCustomFormat() : "{HH}:{mm}:{ss}"),
      ring_thickness: template?.ring_thickness ?? 10, ease: template?.ease || "linear", tick: template?.tick ?? 100, ms: template?.ms || "off",
      dotsCount: template?.dotsCount ?? 60, mb_bars: template?.mb_bars ?? null, mb_ticks: template?.mb_ticks ?? null, letters_n: template?.letters_n ?? null, lettersSubanimation: template?.lettersSubanimation,
      lettersSubanimationSettings: template?.lettersSubanimationSettings, stack: template?.stack,
      triggers: template?.triggers || [], doneSoundDataUrl: template?.doneSoundDataUrl || null, doneTts: template?.doneTts || "", prestigeLevel:0,
      smartMethod: template?.smartMethod || "manifold", smartUrl: template?.smartUrl || ""
    };

    editorTimerSignature = id && currentUser?.agentConnections ? timerSyncIndex([draft]).get(String(id)) : undefined;
    hasTimerFullscreenOverride = Array.isArray(draft.fullscreenControls);
    $("#timerFullscreenSection").open = false;
    fillFullscreenControls($("#timerFullscreenControls"), effectiveFullscreenControls(draft));
    $("#timerAwakeFullscreen").value = ["on","off"].includes(draft.awakeFullscreen) ? draft.awakeFullscreen : "";
    $("#timerAwakeBoard").checked = draft.awakeBoard === true;
    $("#fullscreenPlacement").value = validFullscreenPlacement(draft.fullscreenPlacement);
    $("#fullscreenText").value = validFullscreenText(draft.fullscreenText);
    previewFullscreenLayout();
    f.name.value = (editingTemplate ? template.name : draft.name)||""; f.mode.value=draft.style === "wheel" ? "chance" : draft.mode || "duration"; f.style.value=draft.style||"bar"; f.color.value=draft.color||"#6c7bff";
    if (f.color2) f.color2.value = draft.color2 || draft.color || "#6c7bff";
    $("#timerAutoDelete").value = draft.autoDeleteOnFinish === true ? "on" : draft.autoDeleteOnFinish === false ? "off" : "default";
    loadTimerFormat(draft);
    $("#formatSettings").open = f.units.value === "custom";
    f.ring_thickness.value=draft.ring_thickness??10; f.ease.value=draft.ease||"linear"; f.tick.value=draft.tick??100; f.ms.value=draft.ms||"off";
    f.mb_bars.value = draft.mb_bars ?? ""; f.mb_ticks.value = draft.mb_ticks ?? ""; if (f.letters_n) f.letters_n.value = draft.letters_n ?? "";
    f.lettersSubanimation.value = normalizeSubanimation(draft.lettersSubanimation);
    lettersSubanimationEditor.load(draft.lettersSubanimationSettings, {
      color: f.color.value, color2: f.color2.value, ring_thickness: Math.min(5, +f.ring_thickness.value),
      mb_bars: draft.mb_bars, mb_ticks: draft.mb_ticks
    });
    loadWheelCountdown(draft.wheel);
    timerStackEditor.load(draft.stack ?? (!id && template?.style !== "multibar" ? { layout: "vertical" } : null), draft);
    if (f.smartMethod) f.smartMethod.value = draft.smartMethod || "manifold";
    if (f.smartUrl) f.smartUrl.value = draft.smartUrl || "";
    if (draft.startOverrideMs && typeof draft.startOverrideMs === "number"){
      try { f.startWhen.value = toLocalDatetime(new Date(draft.startOverrideMs)); }
      catch(e){ f.startWhen.value = ""; }
    } else {
      f.startWhen.value = "";
    }
    f.startPct.value = (draft.startOverridePct ?? "") === null ? "" : (draft.startOverridePct ?? "");

    const loopSource = draft.loopConfig ?? template?.loopConfig ?? DEFAULT_LOOP_CONFIG;
    const loopReferenceMs = draft.mode === "datetime"
      ? (typeof draft.targetMs === "number" ? draft.targetMs : (f.when && f.when.value ? parseLocalDateTime(f.when.value) : null))
      : null;
    const sanitizedLoop = sanitizeLoopConfig(loopSource, draft.mode, loopReferenceMs);
    if (f.loopInterval) f.loopInterval.value = sanitizedLoop.interval;
    refreshWeeklyStartOptions(sanitizedLoop.weekStartOffset);
    if (f.loopUnit) {
      suppressLoopUnitChange = true;
      if (f.loopUnit.querySelector(`option[value="${sanitizedLoop.unit}"]`)) {
        f.loopUnit.value = sanitizedLoop.unit;
      } else if (f.loopUnit.options.length) {
        f.loopUnit.selectedIndex = 0;
      }
      suppressLoopUnitChange = false;
    }
    shortTermEventsDraft = cloneShortTermEvents(sanitizedLoop.events || []);
    if (f.loopWeeklyDays) {
      const selectedDays = new Set((sanitizedLoop.weeklyDays || []).map(day => String(clamp(Number(day), 0, 6))));
      const inputs = $$('input[type="checkbox"]', f.loopWeeklyDays);
      for (const input of inputs) {
        input.checked = selectedDays.has(input.value);
      }
    }
    if (f.loopMonthlyMode) {
      if (f.loopMonthlyMode.querySelector(`option[value="${sanitizedLoop.monthlyMode}"]`)) {
        f.loopMonthlyMode.value = sanitizedLoop.monthlyMode;
      } else if (f.loopMonthlyMode.options.length) {
        f.loopMonthlyMode.selectedIndex = 0;
      }
    }
    if (f.loopMonthlyDay) f.loopMonthlyDay.value = sanitizedLoop.monthlyDay;
    if (f.loopMonthlyOrdinal) {
      if (f.loopMonthlyOrdinal.querySelector(`option[value="${sanitizedLoop.monthlyOrdinal}"]`)) {
        f.loopMonthlyOrdinal.value = sanitizedLoop.monthlyOrdinal;
      } else if (f.loopMonthlyOrdinal.options.length) {
        f.loopMonthlyOrdinal.selectedIndex = 0;
      }
    }
    if (f.loopMonthlyWeekday) f.loopMonthlyWeekday.value = String(sanitizedLoop.monthlyWeekday);
    if (f.loopEnabled) {
      const loopsAllowed = isLoopsFeatureEnabled();
      const supportedMode = draft.mode === "duration" || draft.mode === "datetime";
      f.loopEnabled.checked = loopsAllowed && supportedMode && sanitizedLoop.enabled;
    }
    f.loopStartBehavior.value = sanitizedLoop.startBehavior;
    f.loopStartDay.value = String(sanitizedLoop.startDayOffset);
    f.loopStartTime.value = sanitizedLoop.startTime;
    $$("[data-loop-start-day]").forEach((input, day) => { input.value = sanitizedLoop.startWeekdays[day]; });
    updateLoopStartFields();
    updateShortTermSummary();

    renderTrList(draft.triggers||[]);
    f.addPctBtn.onclick = ()=> $("#trList").appendChild(trRow({type:"percent", valuePercent:25, action:"tts", ttsTemplate:"{left} left"}));
    f.addTimeBtn.onclick = ()=> $("#trList").appendChild(trRow({type:"time", valueTimeStr:"05:00", action:"sound"}));
    f.addIntBtn.onclick = ()=> $("#trList").appendChild(trRow({type:"interval", intervalSec:60, action:"tts", ttsTemplate:"{left} remaining"}));

    ;['change','input'].forEach(ev=>{
      [f.days,f.hours,f.minutes,f.seconds,f.when,f.letters_n,f.startWhen,f.startPct]
        .forEach(el=> el && el.addEventListener(ev, updateLettersPreview));
    });
    updateLoopingMonthlyModeFields();

    if (f.mode.value === "duration" || editingTemplate){
      const ms = draft.duration ?? 60000;
      const ds=Math.floor(ms/86400000), hs=Math.floor(ms/3600000)%24, ms2=Math.floor(ms/60000)%60, ss=Math.floor(ms/1000)%60;
      f.days.value=ds; f.hours.value=hs; f.minutes.value=ms2; f.seconds.value=ss;
    }
    if (f.mode.value !== "duration" || editingTemplate){
      try{ const dt=(typeof draft.targetMs==="number" && draft.targetMs>0) ? new Date(draft.targetMs) : new Date(Date.now()+3600000); f.when.value = toLocalDatetime(dt);}catch(e){ f.when.value=""; }
    }

    customFormatRow.classList.toggle("invisible", f.units.value!=="custom");
    f.units.onchange = updateStyleUI;
    const durFields = $("#durationFields"), dtFields = $("#datetimeFields"), smartFields = $("#smartFields");
    const startOverrideRow = $("#startOverrideRow");
    const startPctRow = $("#startPctRow");
    function toggleMode(){
      const mode = f.mode.value;
      const isDur = mode === "duration";
      const isSmart = mode === "smart";
      const chance = mode === "chance";
      for (const option of f.style.options) {
        const unavailable = (option.value === "wheel") !== chance;
        option.hidden = option.disabled = unavailable;
      }
      if (chance) f.style.value = "wheel";
      else if (f.style.value === "wheel") f.style.value = "bar";
      updateStyleUI();
      durFields.classList.toggle("invisible", !isDur);
      dtFields.classList.toggle("invisible", isDur || isSmart || chance);
      if (smartFields) smartFields.classList.toggle("invisible", !isSmart);
      $("#smartDeadlineTools").classList.toggle("invisible", !isSmart);
      if (startOverrideRow) startOverrideRow.classList.toggle("invisible", isDur || chance);
      if (startPctRow) startPctRow.classList.toggle("invisible", isDur || chance);
      updateLoopingSectionVisibility();
      updateLoopingFieldsForMode();
    }
    toggleMode();
    f.mode.onchange = toggleMode;
    loadOptionalTemplateFields(template);

    try{ editor.showModal ? editor.showModal() : editor.setAttribute("open",""); } catch(e){ editor.setAttribute("open",""); }
  }

  // --- START: Authentication and Sync Functions ---
  
  function updateUIForLoginState() {
    const isLoggedIn = !!currentUser;
    const role = getCurrentRole();
    if (settingsSignedIn) settingsSignedIn.classList.toggle('invisible', !isLoggedIn);
    if (settingsSignedOut) settingsSignedOut.classList.toggle('invisible', isLoggedIn);
    if (settingsUserEmail) settingsUserEmail.textContent = isLoggedIn ? currentUser.email : "";
    if (settingsRoleDisplay) {
      if (isLoggedIn) {
        settingsRoleDisplay.textContent = `Role: ${role}`;
        settingsRoleDisplay.classList.remove('invisible');
      } else {
        settingsRoleDisplay.textContent = "";
        settingsRoleDisplay.classList.add('invisible');
      }
    }
    if (settingsBtn) {
      settingsBtn.title = isLoggedIn ? `Settings (${role})` : "Settings";
      settingsBtn.dataset.role = role;
    }
    const agentSection = $("#settingsAgentSection");
    if (agentSection) {
      agentSection.hidden = !currentUser?.agentConnections;
      if (agentSection.hidden) {
        agentSection.open = false;
        clearAgentKey();
      }
    }
    updateDefaultSettingsSection();
    updateLoopFeatureToggle();
    updatePercentHoverToggle();
    updateLoopingSectionVisibility();
  }

  function clearAgentKey() {
    $("#settingsAgentKey").value = "";
    $("#settingsAgentNew").hidden = true;
  }

  const agentSection = $("#settingsAgentSection");
  if (agentSection) {
    const status = $("#settingsAgentStatus");
    const create = $("#settingsAgentCreate");
    const label = $("#settingsAgentLabel");
    const keyList = $("#settingsAgentKeys");
    let busy = false;
    const isCurrent = account => currentUser?.id === account && agentSection.open && settingsDialog.open;
    async function loadKeys(account) {
      const { url, keys } = await cloud.agentConnections();
      if (!isCurrent(account)) return;
      $("#settingsAgentUrl").value = url;
      keyList.replaceChildren(...keys.map(key => {
        const row = document.createElement("p");
        const permission = key.scope === "timers:write" ? "Manage timers and templates" : "View only";
        row.append(`${key.label} · ${permission} · Expires ${new Date(key.expiresAt).toLocaleDateString()} `);
        const revoke = document.createElement("button");
        revoke.className = "btn";
        revoke.type = "button";
        revoke.textContent = "Revoke";
        revoke.setAttribute("aria-label", `Revoke ${key.label}`);
        revoke.addEventListener("click", () => keyAction({ action: "revoke", id: key.id }, "Connection revoked."));
        row.append(revoke);
        return row;
      }));
    }

    async function keyAction(body, message) {
      if (busy || !currentUser?.agentConnections) return;
      busy = create.disabled = true;
      const account = currentUser.id;
      status.textContent = "";
      try {
        if (body) {
          clearAgentKey();
          const result = await cloud.agentConnections(body);
          if (!isCurrent(account)) return;
          if (result.key) {
            $("#settingsAgentKey").value = result.key;
            $("#settingsAgentNew").hidden = false;
            label.value = "";
          }
          status.textContent = message;
        }
        await loadKeys(account);
      } catch (error) {
        if (isCurrent(account)) status.textContent = error.message;
      } finally { busy = create.disabled = false; }
    }

    agentSection.addEventListener("toggle", () => {
      if (agentSection.open) keyAction();
      else clearAgentKey();
    });
    settingsDialog.addEventListener("close", () => {
      agentSection.open = false;
      clearAgentKey();
      keyList.replaceChildren();
      status.textContent = "";
    });
    create.addEventListener("click", () => {
      if (!label.value.trim()) {
        status.textContent = "Enter a connection name.";
        label.focus();
        return;
      }
      keyAction({ action: "create", label: label.value, scope: $("#settingsAgentScope").value }, "Connection key created.");
    });
    $("#settingsAgentCopy").addEventListener("click", async () => {
      const input = $("#settingsAgentKey");
      try {
        await navigator.clipboard.writeText(input.value);
        if (agentSection.open) status.textContent = "Connection key copied.";
      } catch {
        input.select();
        status.textContent = "Copy the selected connection key.";
      }
    });
  }

  function openSettingsDialog() {
    renderAccountFormats();
    if (!settingsDialog) return;
    updateUIForLoginState();
    refreshFullscreenControls();
    try {
      settingsDialog.showModal ? settingsDialog.showModal() : settingsDialog.setAttribute("open", "");
    } catch (e) {
      settingsDialog.setAttribute("open", "");
    }
    if (settingsBtn) settingsBtn.setAttribute('aria-expanded', 'true');
  }

  function closeSettingsDialog() {
    if (!settingsDialog) return;
    try {
      settingsDialog.close ? settingsDialog.close() : settingsDialog.removeAttribute("open");
    } catch (e) {
      settingsDialog.removeAttribute("open");
    }
    if (settingsBtn) settingsBtn.setAttribute('aria-expanded', 'false');
  }

  function openAuthDialog(isSignUpMode = false) {
    if (!authDialog) return;
    const title = $("#authTitle");
    const submitBtn = $("#authSubmitBtn");
    const switchLink = $("#authModeSwitch");

    if (submitBtn) submitBtn.disabled = false;

    $("#auth_email").value = '';
    $("#auth_password").value = '';
    $("#authFactor").classList.add("invisible");
    $("#authFactorCode").value = "";
    $("#authUseBackup").checked = false;
    $("#authStatus").textContent = "";
    $("#authLocalOptions").hidden = true;
    $("#auth_email").disabled = $("#auth_password").disabled = false;
    $("#authForgot").hidden = isSignUpMode;
    switchLink.hidden = false;
    cloud?.cancelFactor?.();

    if (isSignUpMode) {
      if (title) title.textContent = "Sign Up";
      if (submitBtn) submitBtn.textContent = "Create Account";
      if (switchLink) switchLink.textContent = "Already have an account? Log In";
    } else {
      if (title) title.textContent = "Log In";
      if (submitBtn) submitBtn.textContent = "Log In";
      if (switchLink) switchLink.textContent = "Need an account? Sign Up";
    }
    // Gracefully handle browsers that do not support <dialog>.showModal()
    try {
      if (typeof authDialog.showModal === "function") {
        authDialog.showModal();
      } else {
        authDialog.setAttribute("open", "");
      }
    } catch (e) {
      authDialog.setAttribute("open", "");
    }
  }
  
  $("#authLocalContinue").addEventListener("click", () => {
    $("#auth_password").value = $("#authFactorCode").value = "";
    cloud?.cancelFactor?.();
    closeAuthDialog();
  });
  $("#authLocalExport").addEventListener("click", () => exportBtn.click());

  async function handleAuthSubmit() {
    const email = $("#auth_email").value.trim();
    const password = $("#auth_password").value;
    const isSignUpMode = $("#authTitle").textContent === "Sign Up";
    const submitBtn = $("#authSubmitBtn");
    const factorPending = !$("#authFactor").classList.contains("invisible");

    if (!factorPending && (!email || !password)) {
      alert("Email and password are required.");
      return;
    }
    
    submitBtn.disabled = true;
    submitBtn.textContent = "Working...";
    $("#authLocalOptions").hidden = true;
    $("#authStatus").textContent = "";

    try {
      if (factorPending) {
        await finishAccountLogin(await cloud.finishLogin($("#authFactorCode").value.trim(), $("#authUseBackup").checked));
      } else if (isSignUpMode) {
        await handleSignUp(email, password);
      } else {
        await handleLogin(email, password);
      }
    } catch (error) {
      const unavailable = error.status >= 500 || error instanceof TypeError || !navigator.onLine;
      $("#authLocalOptions").hidden = !unavailable;
      $("#authStatus").textContent = unavailable
        ? "Can’t reach your cloud account right now. Try again later or continue without signing in."
        : error.message || "Could not sign in. Try again.";
    } finally {
        submitBtn.disabled = false;
        const currentModeIsSignUp = $("#authTitle").textContent === "Sign Up";
        submitBtn.textContent = !$("#authFactor").classList.contains("invisible")
          ? "Verify code" : currentModeIsSignUp ? "Create Account" : "Log In";
    }
  }

  const passwordSave = $("#settingsPasswordSave");
  if (passwordSave) passwordSave.addEventListener("click", async () => {
    const current = $("#settingsCurrentPassword");
    const next = $("#settingsNewPassword");
    const confirmPassword = $("#settingsConfirmPassword");
    const status = $("#settingsPasswordStatus");
    if (!current.value || next.value.length < 8 || next.value.length > 1024 || next.value !== confirmPassword.value) {
      status.textContent = "Enter your current password and matching new passwords (8–1024 characters).";
      return;
    }
    passwordSave.disabled = true;
    status.textContent = "Saving…";
    try {
      await cloud.changePassword(current.value, next.value);
      current.value = next.value = confirmPassword.value = "";
      status.textContent = "Password changed. Other sessions have been signed out.";
    } catch (error) { status.textContent = error.message; }
    finally { passwordSave.disabled = false; }
  });

  async function handleSignUp(email, password) {
    await cloud.signup(email, password);
    closeAuthDialog();
    openAuthDialog(false);
  }

  async function handleLogin(email, password) {
    const user = await cloud.login(email, password);
    if (user.twoFactorRedirect) {
      if (!authDialog.open) { cloud.cancelFactor(); return; }
      $("#auth_password").value = "";
      $("#auth_email").disabled = $("#auth_password").disabled = true;
      $("#authForgot").hidden = $("#authModeSwitch").hidden = true;
      $("#authFactor").classList.remove("invisible");
      $("#authStatus").textContent = "Enter a code from your authenticator app, or use a backup code.";
      $("#authFactorCode").focus();
      return;
    }
    await finishAccountLogin(user);
  }

  async function finishAccountLogin(user) {
    verifiedTimerBoard = false;
    timerSyncEpoch++;
    currentUser = { id: user._id, email: user.email, role: extractRoleFromRecord(user),
      agentConnections: user.agentConnections === true };
    loadTemplatesForAccount();
    localStorage.removeItem(syncStorageKey("base", currentUser.id));
    localStorage.setItem("hyperTimer_sync_boardAccount", currentUser.id);
    cloudAccountMissing = false;
    localStorage.setItem(KEY_USER, JSON.stringify(currentUser));
    persistedPreferenceStatus = { message: "", tone: "neutral" };
    lastPreferenceStatus = { message: "", tone: "neutral" };
    applyPreferencesToState(loadPreferencesForCurrentUser(), { save: false });
    renderPreferencesStatus();
    updateUIForLoginState();
    closeAuthDialog();
    await syncTimers();
    refreshSmartTimers();
  }

  const recoveryDialog = $("#passwordResetDialog");
  let resetToken = new URLSearchParams(location.hash.slice(1)).get("resetPassword");
  if (resetToken) {
    history.replaceState(null, "", location.pathname + location.search);
    openRecovery();
  }
  function openRecovery(email = "") {
    $("#recoveryEmail").value = email;
    $("#recoveryPassword").value = "";
    $("#recoveryEmail").closest(".field").classList.toggle("invisible", !!resetToken);
    $("#recoveryPassword").closest(".field").classList.toggle("invisible", !resetToken);
    $("#recoverySubmit").textContent = resetToken ? "Save new password" : "Send reset link";
    $("#recoveryStatus").textContent = "";
    recoveryDialog.showModal();
  }
  $("#authForgot").addEventListener("click", () => {
    const email = $("#auth_email").value;
    closeAuthDialog();
    openRecovery(email);
  });
  recoveryDialog.addEventListener("close", () => {
    resetToken = null;
    $("#recoveryPassword").value = "";
  });
  $("#passwordResetForm").addEventListener("submit", async event => {
    if (event.submitter?.value === "cancel") return;
    event.preventDefault();
    const button = $("#recoverySubmit");
    const status = $("#recoveryStatus");
    const email = $("#recoveryEmail").value.trim();
    const password = $("#recoveryPassword").value;
    if (resetToken ? password.length < 8 : !email || !$("#recoveryEmail").validity.valid) {
      status.textContent = resetToken ? "Use at least eight characters." : "Enter the email address on your account.";
      return;
    }
    button.disabled = true;
    try {
      if (resetToken) {
        await cloud.resetPassword(resetToken, password);
        recoveryDialog.close();
        openAuthDialog();
        $("#authStatus").textContent = "Password changed. Sign in with your new password.";
      } else {
        await cloud.requestPasswordReset(email);
        status.textContent = "If this email is attached to an account, check your inbox for a reset link.";
      }
    } catch (error) { status.textContent = error.message; }
    finally { button.disabled = false; }
  });

  const factorSection = $("#settingsFactorSection");
  const factorStatus = $("#settingsFactorStatus");
  const factorToggle = $("#settingsFactorToggle");
  let factorEnabled = false;
  function clearFactorSetup() {
    $("#settingsFactorPassword").value = $("#settingsFactorCode").value = $("#settingsFactorKey").value = "";
    $("#settingsFactorCodes").textContent = "";
    $("#settingsFactorSetup").hidden = $("#settingsFactorBackup").hidden = true;
  }
  factorSection.addEventListener("toggle", async () => {
    clearFactorSetup();
    const controls = $("#settingsFactorControls");
    controls.hidden = true;
    if (!factorSection.open) return;
    factorStatus.textContent = "Checking two-factor settings…";
    try {
      const session = await cloud.authSession();
      if (!session?.user) throw new Error("Sign in to manage two-factor authentication.");
      if (!factorSection.open) return;
      if (typeof session.user.twoFactorEnabled !== "boolean") throw new Error("Two-factor authentication is unavailable.");
      factorEnabled = session.user.twoFactorEnabled;
      factorToggle.textContent = factorEnabled ? "Turn off two-factor authentication" : "Set up authenticator";
      factorStatus.textContent = factorEnabled ? "Authenticator is enabled." : "Authenticator is off.";
      controls.hidden = false;
    } catch (error) { factorStatus.textContent = error.message; }
  });
  settingsDialog.addEventListener("close", () => {
    factorSection.open = false;
    clearFactorSetup();
  });
  factorToggle.addEventListener("click", async () => {
    const input = $("#settingsFactorPassword");
    if (!input.value) { factorStatus.textContent = "Enter your current password."; return; }
    factorToggle.disabled = true;
    try {
      const data = await cloud.factor(factorEnabled ? "disable" : "enable", { password: input.value });
      clearFactorSetup();
      if (!factorSection.open) return;
      if (factorEnabled) {
        factorEnabled = false;
        factorToggle.textContent = "Set up authenticator";
        factorStatus.textContent = "Authenticator is off.";
      } else {
        $("#settingsFactorKey").value = new URL(data.totpURI).searchParams.get("secret");
        $("#settingsFactorCodes").textContent = data.backupCodes.join("\n");
        $("#settingsFactorSetup").hidden = false;
        factorStatus.textContent = "Verify an authenticator code to finish setup.";
      }
    } catch (error) { factorStatus.textContent = error.message; }
    finally { factorToggle.disabled = false; }
  });
  $("#settingsFactorVerify").addEventListener("click", async event => {
    const input = $("#settingsFactorCode");
    if (!/^\d{6}$/.test(input.value)) { factorStatus.textContent = "Enter a six-digit code."; return; }
    event.currentTarget.disabled = true;
    const button = event.currentTarget;
    try {
      await cloud.factor("verify-totp", { code: input.value });
      factorEnabled = true;
      input.value = $("#settingsFactorKey").value = "";
      $("#settingsFactorSetup").hidden = true;
      $("#settingsFactorBackup").hidden = !factorSection.open;
      factorToggle.textContent = "Turn off two-factor authentication";
      factorStatus.textContent = "Authenticator is enabled.";
    } catch (error) { factorStatus.textContent = error.message; }
    finally { button.disabled = false; }
  });

  async function handleLogout() {
    if (confirm("Are you sure you want to log out? Your timers will remain on this device but will no longer sync.")) {
      try { await cloud.logout(); } catch {}
      closeSettingsDialog();
      if (currentUser?.id && localStorage.getItem(syncStorageKey("base", currentUser.id))) {
        const base = activeSyncBaseline(currentUser.id);
        const local = timerSyncIndex(timers);
        if (base.size !== local.size || [...base].some(([id, value]) => local.get(id) !== value)) {
          try { archiveSyncBoard(currentUser.id, timers); }
          catch (error) { alert("Free up browser storage or export your timers before logging out."); return; }
        }
      }
      currentUser = null;
      loadTemplatesForAccount();
      localStorage.removeItem("hyperTimer_sync_boardAccount");
      verifiedTimerBoard = false;
      queuedTimerSync = false;
      timerSyncEpoch++;
      cloudAccountMissing = false;
      localStorage.removeItem(KEY_USER);
      persistedPreferenceStatus = { message: "", tone: "neutral" };
      lastPreferenceStatus = { message: "", tone: "neutral" };
      applyPreferencesToState(loadPreferencesForCurrentUser(), { save: false });
      renderPreferencesStatus();
      updateUIForLoginState();
      render();
    }
  }
  
  function showAccountSync(account, state, message, last = null) {
    if (account !== currentUser?.id) return;
    const lastKey = syncStorageKey("last", account);
    if (last) localStorage.setItem(lastKey, String(last));
    const stamp = Number(localStorage.getItem(lastKey));
    $("#accountSyncStatus").dataset.state = state;
    $("#accountSyncHeadline").textContent = message;
    $("#accountSyncDetail").textContent = stamp ? `Last successful sync · ${new Date(stamp).toLocaleString()}`
      : "This device has yet to finish a sync.";
  }

  async function syncTimers({ includePreferences = false } = {}) {
    const account = currentUser?.id;
    if (!account) return;
    if (syncInFlight) return syncInFlight;
    const epoch = timerSyncEpoch;
    const stillSignedIn = () => account === currentUser?.id && epoch === timerSyncEpoch;
    const fetchAccount = async () => {
      const remote = await cloud.account();
      if (remote._id !== account) throw new Error("Account identity changed. Sign in again.");
      return remote;
    };
    async function reconcile() {
      cloudAccountMissing = false;
      if (!stillSignedIn()) return;
      const remote = await fetchAccount();
      if (!stillSignedIn()) return;
      await syncTemplates(account, remote, stillSignedIn);
      if (!stillSignedIn()) return;
      if (!Array.isArray(remote.timers)) throw new Error("Invalid cloud timer list.");
      const cloudTimers = remote.timers.map(migrateTimer);
      const localTimers = JSON.parse(localStorage.getItem(KEY_TIMERS) || "[]").map(migrateTimer);
      const baseline = activeSyncBaseline(account);
      const merge = baseline
        ? mergeTimerChanges(baseline, localTimers, cloudTimers)
        : { timers: cloudTimers, changed: false, conflict: localTimers.length > 0
          && JSON.stringify([...timerSyncIndex(localTimers)].sort()) !== JSON.stringify([...timerSyncIndex(cloudTimers)].sort()) };
      if (merge.conflict) archiveSyncBoard(account, localTimers);
      if (merge.changed) {
        // Check again before a whole-record PATCH. The REST API has no documented atomic version check.
        const latest = await fetchAccount();
        if (!stillSignedIn()) return;
        if (JSON.stringify(latest.timers) !== JSON.stringify(remote.timers)
          || JSON.stringify(latest.last_modified) !== JSON.stringify(remote.last_modified)) {
          throw new Error("Cloud timers changed during sync. Local changes are queued for retry.");
        }
        // Preserve the board just read from the cloud before submitting a replacement.
        if (!merge.conflict) archiveSyncBoard(account, cloudTimers);
        await patchAccount({ timers: merge.timers, last_modified: new Date().toISOString() });
        if (!stillSignedIn()) return;
      }

      localStorage.setItem(syncStorageKey("base", account), JSON.stringify([...timerSyncIndex(merge.timers)]));
      // A save may have landed while the PATCH was in flight. Carry its delta into the next pass.
      const newestLocal = JSON.parse(localStorage.getItem(KEY_TIMERS) || "[]").map(migrateTimer);
      const next = mergeTimerChanges(timerSyncIndex(localTimers), newestLocal, merge.timers);
      if (next.conflict) archiveSyncBoard(account, newestLocal);
      const before = JSON.stringify([...timerSyncIndex(timers)].sort());
      localStorage.setItem(KEY_TIMERS, JSON.stringify(next.timers));
      displayedTimerBaseline = timerSyncIndex(next.timers);
      if (before !== JSON.stringify([...timerSyncIndex(next.timers)].sort())) {
        timers = next.timers;
        render();
      }
      const role = extractRoleFromRecord(remote);
      const agentConnections = remote.agentConnections === true;
      if (currentUser.role !== role || currentUser.agentConnections !== agentConnections) {
        currentUser.role = role;
        currentUser.agentConnections = agentConnections;
        localStorage.setItem(KEY_USER, JSON.stringify(currentUser));
        updateUIForLoginState();
        render();
      }
      if (!verifiedTimerBoard || includePreferences) {
        const prefs = remote.Settings ?? remote.settings ?? remote.preferences;
        if (prefs && typeof prefs === "object") {
          applyPreferencesToState(prefs, { save: true });
        } else if (includePreferences) {
          await pushPreferencesToCloud();
        }
      }
      verifiedTimerBoard = true;
      showAccountSync(account, merge.conflict || next.conflict ? "pending" : "complete",
        merge.conflict || next.conflict ? "Cloud kept · Local copy available" : "Timers are up to date", Date.now());
      renderSyncRecovery();
    }

    showAccountSync(account, "checking", "Checking for changes…");
    settingsSyncBtn.disabled = true;
    settingsSyncBtn.textContent = "Syncing…";
    const task = async () => {
      do {
        queuedTimerSync = false;
        if (navigator.locks) await navigator.locks.request(`hyperTimer-sync-${account}`, reconcile);
        else await reconcile();
      } while (queuedTimerSync && stillSignedIn());
    };
    syncInFlight = task().catch(error => {
      console.error("Sync failed:", error);
      const base = activeSyncBaseline(account);
      const local = timerSyncIndex(timers.map(migrateTimer));
      const pending = base && (base.size !== local.size || [...base].some(([id, value]) => local.get(id) !== value));
      const headline = pending ? "Changes waiting to sync" : navigator.onLine ? "Sync unavailable" : "Offline";
      showAccountSync(account, "pending", headline);
      settingsSyncBtn.textContent = "Retry Sync";
      renderSyncRecovery();
    }).finally(() => {
      syncInFlight = null;
      settingsSyncBtn.disabled = false;
      if (settingsSyncBtn.textContent === "Syncing…") settingsSyncBtn.textContent = "Sync Now";
      if (!stillSignedIn() && currentUser) syncTimers();
    });
    return syncInFlight;
  }

  async function patchAccount(partialPayload) {
    if (!currentUser || !currentUser.id) {
      throw new Error("no-current-user");
    }
    if (cloudAccountMissing) {
      throw new Error("account-not-found");
    }
    return cloud.patch(partialPayload);
  }

  async function pushPreferencesToCloud() {
    if (!currentUser || !currentUser.id) {
      return false;
    }
    try {
      const sanitizedPrefs = sanitizePreferences(userPreferences);
      await patchAccount({ Settings: sanitizedPrefs, preferences: sanitizedPrefs });
      return true;
    } catch (error) {
      if (error.message === "no-current-user") {
        return false;
      }
      throw error;
    }
  }
  // --- END: Authentication and Sync Functions ---

  function templateStillCurrent() {
    const source = editorSourceTemplate;
    if (!source?.id || templates.some(template => template.id === source.id &&
      timerSyncIndex([template]).get(String(template.id)) === timerSyncIndex([source]).get(String(source.id)))) return true;
    const status = $("#templateEditorStatus");
    status.hidden = false;
    status.textContent = "This template changed during editing. Reopen it to edit the latest version.";
    return false;
  }

  async function saveEditorTemplate(update = false) {
    if (update && !templateStillCurrent()) return;
    if (editingTemplate && (!editorSourceTemplate.id || editorSourceTemplate.fields ||
      $$("#templateFieldList input").some(input => input.checked !== input.defaultChecked))) return saveOptionalTemplate(update);
    const isWheel = f.style.value === "wheel";
    let wheel;
    if (isWheel) {
      if (!canUseWheel() || !wheelEditor) return;
      try { wheel = wheelEditor.template(wheelCountdownEditor.read()); }
      catch (error) { $("#wheelEditorStatus").textContent = error.message; return; }
    }
    const existingTimer = timers.find(timer => timer.id === editId);
    const source = editingTemplate ? editorSourceTemplate : existingTimer || editorSourceTemplate;
    const triggers = isWheel ? [] : await collectTrEntries(new Map((source?.triggers || []).map(trigger => [trigger.id, trigger])));
    let sound = isWheel ? null : source?.doneSoundDataUrl || null;
    if (!isWheel && f.doneSound.files[0]) {
      sound = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(f.doneSound.files[0]);
      });
    }
    const tpl = {
      mode: source?.mode, duration: source?.duration, targetMs: source?.targetMs,
      startOverrideMs: source?.startOverrideMs, startOverridePct: source?.startOverridePct,
      smartMethod: source?.smartMethod, smartUrl: source?.smartUrl, loopConfig: source?.loopConfig,
      awakeFullscreen: $("#timerAwakeFullscreen").value,
      awakeBoard: $("#timerAwakeBoard").checked,
      fullscreenPlacement: $("#fullscreenPlacement").value,
      fullscreenText: $("#fullscreenText").value,
      fullscreenControls: readTimerFullscreenOverride(),
      id: update && editorSourceTemplate.id ? editorSourceTemplate.id : uid("tpl_"), name: f.name.value.trim() || "Template", style: f.style.value, color: f.color.value,
      color2: f.color2.value || f.color.value,
      units: f.units.value, percentDigits: percentageDigits($("#percentDigits").value),
      format: resolveFormatForUnits(f.units.value, f.format.value),
      ring_thickness: +f.ring_thickness.value || 10,
      ease: f.ease.value, tick: +f.tick.value || 100, ms: f.ms.value,
      mb_bars: f.mb_bars.value? Math.max(2, Math.min(5, +f.mb_bars.value)) : null,
      lettersSubanimation: normalizeSubanimation(f.lettersSubanimation.value),
      lettersSubanimationSettings: lettersSubanimationEditor.read(),
      letters_n: (f.letters_n && f.letters_n.value) ? Math.max(1, Math.min(7, +f.letters_n.value)) : null,
      mb_ticks: f.mb_ticks.value? Math.max(8, Math.min(40, +f.mb_ticks.value)) : null,
      ...(f.style.value === "multibar" ? timerStackEditor.read() : {}),
      wheel, triggers, doneSoundDataUrl:sound, doneTts: isWheel ? "" : f.doneTts.value
    };
    if (tpl.style === "pro"){
      tpl.splitStyles = structuredClone(source?.splitStyles || PRO_SPLIT_STYLES);
      tpl.splitSettings = source?.splitSettings ? structuredClone(source.splitSettings) : null;
    }
    if (update && editorSourceTemplate.id) templates = templates.map(item => item.id === tpl.id ? { ...item, ...tpl } : item);
    else {
      if (!update && editingTemplate && tpl.name === editorSourceTemplate.name) tpl.name += " copy";
      else if (!f.name.value.trim()) tpl.name = pickTemplateName(tpl);
      templates.push(tpl);
    }
    saveTemplates();
    if (editingTemplate) {
      editor.close();
      openTemplateMenu();
    } else alert("Saved template: " + tpl.name);
  }
  let templateSaving = false;
  async function runTemplateSave(update) {
    if (templateSaving) return;
    templateSaving = true;
    try { await saveEditorTemplate(update); }
    catch (error) { alert("Could not save the template. Check the sound file and browser storage."); }
    finally { templateSaving = false; }
  }
  $("#saveTplBtn").addEventListener("click", () => runTemplateSave(false));
  $("#saveTplCopy").addEventListener("click", event => {
    event.stopPropagation();
    runTemplateSave(false);
  });

  async function chooseSaveAnimationBehavior() {
    if (userPreferences.saveAnimationBehavior !== "ask") return userPreferences.saveAnimationBehavior;
    const dialog = $("#saveAnimationDialog");
    dialog.returnValue = "cancel";
    return new Promise(resolve => {
      dialog.addEventListener("close", () => {
        resolve(["reset", "continue"].includes(dialog.returnValue) ? dialog.returnValue : null);
      }, { once: true });
      dialog.showModal();
    });
  }

  function applySaveAnimationBehavior(record, existing, behavior, timestamp) {
    const elapsed = behavior === "continue" ? Math.max(0, elapsedMs(existing)) : 0;
    record.start = timestamp - elapsed;
    record.total0 = record.mode === "duration" ? record.duration : Math.max(1, record.targetMs - record.start);
    const remaining = record.mode === "duration" ? record.duration - elapsed : record.targetMs - timestamp;
    record.completed = behavior === "continue" && !!existing.completed && remaining <= 0;
    record._firedMap = behavior === "continue" ? { ...existing._firedMap } : {};
    record._kMap = behavior === "continue" ? { ...existing._kMap } : {};
    record._prevRem = remaining;
    record.paused = !!existing.paused && record.mode === "duration";
    record.pausedAt = record.paused ? timestamp : null;
    record.leftWhenPaused = record.paused ? remaining : null;
    record.mb_plan = planMultiBar(Math.max(1000, record.total0), record.mb_bars || null, record.mb_ticks || null);
    // Rebuild Pro animation plans for the edited total.
    record.splitSettings = null;
  }

  function timerChangedWhileEditing() {
    if (editorTimerSignature === undefined) return false;
    const current = timers.find(timer => timer.id === editId);
    if (current && timerSyncIndex([current]).get(String(editId)) === editorTimerSignature) return false;
    const status = $("#templateEditorStatus");
    status.hidden = false;
    status.textContent = "This timer changed during editing. Reopen it to edit the latest version.";
    return true;
  }

  let timerSaveInProgress = false;
  $("#saveBtn").addEventListener("click", async (e)=>{
    e.preventDefault();
    if (timerSaveInProgress || templateSaving || timerChangedWhileEditing()) return;
    if (editingTemplate) {
      e.stopPropagation();
      $("#saveBtn").disabled = true;
      try { await runTemplateSave(true); } finally { $("#saveBtn").disabled = false; }
      return;
    }
    timerSaveInProgress = true;
    $("#saveBtn").disabled = true;
    try {
    const existing = editId ? timers.find(x=>x.id===editId) : null;
    if (f.style.value === "wheel") {
      if (!canUseChanceTimer(existing || {}) || !wheelEditor) return;
      try {
        const wheelId = existing?.id || uid("t_");
        const countdownSettings = wheelCountdownEditor.read();
        const wheel = await wheelEditor.save(existing, wheelId);
        if (timerChangedWhileEditing()) return;
        wheel.countdownSettings = countdownSettings;
        const record = {
          ...existing, id: wheelId, name: f.name.value.trim() || (wheel.marble ? "Marble Race" : "Wheel timer"),
          style: "wheel", mode: "datetime", start: wheel.startedAt, targetMs: wheel.cutoff,
          total0: wheel.cutoff - wheel.startedAt, color: f.color.value, color2: f.color2.value,
          units: f.units.value, percentDigits: percentageDigits($("#percentDigits").value), fullscreenControls: readTimerFullscreenOverride(), pinned: existing?.pinned,
          fullscreenPlacement: $("#fullscreenPlacement").value, fullscreenText: $("#fullscreenText").value,
          awakeFullscreen: $("#timerAwakeFullscreen").value, awakeBoard: $("#timerAwakeBoard").checked,
          wheel, triggers: [], loopConfig: null, completed: false, paused: false
        };
        if (editorSourceTemplate?.style === "wheel") record.sourceTemplateId = editorSourceTemplate.id;
        const index = timers.findIndex(timer => timer.id === record.id);
        if (index < 0) timers.push(record);
        else timers[index] = record;
        await updateAndSaveTimers();
        editor.close();
      } catch (error) { $("#wheelEditorStatus").textContent = error.message; }
      return;
    }
    if (shortTermCustomStartSelected()) ensureShortTermTarget();
    const loopReferenceMs = f.mode.value === "datetime"
      ? (f.when && f.when.value ? parseLocalDateTime(f.when.value) : existing?.targetMs ?? null)
      : (existing?.mode === "datetime" ? existing.targetMs : null);
    const loopConfig = gatherLoopConfigFromForm(f.mode.value, existing?.loopConfig ?? null, loopReferenceMs);
    if (loopConfig.enabled && loopConfig.startBehavior === "custom") {
      if (!f.loopStartTime.value) { alert("Choose a default loop start time."); return; }
      if (loopConfig.unit === "shortterm") {
        const invalid = invalidShortTermStart(loopConfig, now());
        if (invalid) { alert(`The start time for “${invalid.label}” must be before its end. Choose Previous day for an overnight timer.`); return; }
      } else {
        const target = new Date(loopReferenceMs);
        const targetMinutes = target.getHours() * 60 + target.getMinutes();
        if (loopConfig.startDayOffset === 0 && loopConfig.startWeekdays.concat(loopConfig.startTime).filter(Boolean).some(time => {
          const [hour, minute] = time.split(":").map(Number);
          return hour * 60 + minute >= targetMinutes;
        })) { alert("Each same-day start time must be before the end time. Choose Previous day for an overnight timer."); return; }
      }
    }
    const useScheduleStart = loopConfig.enabled && loopConfig.unit === "shortterm" && loopConfig.startBehavior === "custom";
    const autoDelete = $("#timerAutoDelete").value;
    const base = {
      autoDeleteOnFinish: autoDelete === "default" ? undefined : autoDelete === "on",
      awakeFullscreen: $("#timerAwakeFullscreen").value,
      awakeBoard: $("#timerAwakeBoard").checked,
      fullscreenPlacement: $("#fullscreenPlacement").value,
      fullscreenText: $("#fullscreenText").value,
      fullscreenControls: readTimerFullscreenOverride(),
      id: editId || uid("t_"), name: f.name.value.trim() || "Untitled", style: f.style.value, color: f.color.value,
      color2: f.color2.value || f.color.value,
      units: f.units.value, percentDigits: percentageDigits($("#percentDigits").value),
      format: resolveFormatForUnits(f.units.value, f.format.value),
      ring_thickness: +f.ring_thickness.value || 10,
      ease: f.ease.value, tick: +f.tick.value || 100, ms: f.ms.value,
      mb_bars: f.mb_bars.value? Math.max(2, Math.min(5, +f.mb_bars.value)) : null,
      mb_ticks: f.mb_ticks.value? Math.max(8, Math.min(40, +f.mb_ticks.value)) : null,
      lettersSubanimation: normalizeSubanimation(f.lettersSubanimation.value),
      lettersSubanimationSettings: lettersSubanimationEditor.read(),
      letters_n: f.letters_n.value? Math.max(1, Math.min(7, +f.letters_n.value)) : null,
      ...(f.style.value === "multibar" ? timerStackEditor.read() : {}),
      loopConfig,
      loopCount: existing?.loopCount ?? 0
    };
    const existingMap = new Map(((templateAlertSource || existing || editorSourceTemplate)?.triggers||[]).map(e=>[e.id,e]));
    const triggers = await collectTrEntries(existingMap);

    let doneSoundDataUrl = (templateAlertSource || existing || editorSourceTemplate)?.doneSoundDataUrl || null;
    if (f.doneSound.files && f.doneSound.files[0]){
      const dataUrl = await new Promise(res=>{ const r=new FileReader(); r.onload=()=>res(r.result); r.readAsDataURL(f.doneSound.files[0]); });
      doneSoundDataUrl = dataUrl;
    }

    let record;
    if (f.mode.value === "duration"){
      const dur = msOfDuration(f.days.value, f.hours.value, f.minutes.value, f.seconds.value);
      const start = now();
      const plan = planMultiBar(dur, base.mb_bars||null, base.mb_ticks||null);
      record = { ...base, mode:"duration", duration:dur, start, total0: dur, mb_plan:plan, triggers, doneSoundDataUrl, doneTts:f.doneTts.value||"", prestigeLevel: existing?.prestigeLevel || 0 };
    } else if (f.mode.value === "smart") {
      const method = f.smartMethod.value;
      if (method !== "manifold") { alert("Unsupported smart method"); return; }
      const url = f.smartUrl.value.trim();
      if (!url) { alert("Enter a market URL"); return; }
      const ts = checkedSmartDeadline?.url === url ? checkedSmartDeadline.target : await getExpectedDate(url);
      if (!ts) { alert("Failed to fetch market date"); return; }
      const nowTs = now();
      let startOverrideMs = null;
      let startOverridePct = null;
      let startMs = nowTs;
      if (f.startWhen.value) {
        const parsedStart = parseLocalDateTime(f.startWhen.value);
        if (parsedStart === null) { alert("Invalid start date & time"); return; }
        startOverrideMs = parsedStart;
        startMs = parsedStart;
      } else if (f.startPct.value && f.startPct.value.trim() !== "") {
        const pRaw = parseFloat(f.startPct.value);
        const p = isNaN(pRaw) ? 0 : clamp(pRaw / 100, 0, 0.9999);
        startOverridePct = Math.round(pRaw * 1000) / 1000;
        let candidate = (nowTs - p * ts) / (1 - p);
        if (!Number.isFinite(candidate)) candidate = nowTs;
        startMs = Math.min(nowTs, Math.floor(candidate));
      }
      let tot = ts - startMs;
      if (!Number.isFinite(tot) || tot <= 0) tot = 1000;
      const plan = planMultiBar(tot, base.mb_bars||null, base.mb_ticks||null);
      record = { ...base, mode:"smart", targetMs: ts, start: startMs, startOverrideMs, startOverridePct,
        smartMethod: method, smartUrl: url, total0: tot, mb_plan: plan, triggers, doneSoundDataUrl,
        doneTts: f.doneTts.value || "", prestigeLevel: existing?.prestigeLevel || 0 };
    } else {
      const targetLocal = f.when.value;
      if (!targetLocal) { alert("Select an end date & time"); return; }
      const targetMs = parseLocalDateTime(targetLocal);
      if (targetMs === null) { alert("Invalid end date & time"); return; }
      const nowTs = now();
      let startOverrideMs = null;
      let startOverridePct = null;
      let startMs = nowTs;
      if (useScheduleStart) {
        startMs = loopStartTimestamp(loopConfig, targetMs, 0, 0, nowTs);
        if (!Number.isFinite(startMs) || startMs >= targetMs) {
          alert("The scheduled start must be before the end.");
          return;
        }
      } else if (f.startWhen.value) {
        const parsedStart = parseLocalDateTime(f.startWhen.value);
        if (parsedStart === null) { alert("Invalid start date & time"); return; }
        startOverrideMs = parsedStart;
        startMs = parsedStart;
      } else if (f.startPct.value && f.startPct.value.trim() !== "") {
        const pRaw = parseFloat(f.startPct.value);
        const p = isNaN(pRaw) ? 0 : clamp(pRaw / 100, 0, 0.9999);
        startOverridePct = Math.round(pRaw * 1000) / 1000;
        let candidate = (nowTs - p * targetMs) / (1 - p);
        if (!Number.isFinite(candidate)) candidate = nowTs;
        startMs = Math.min(nowTs, Math.floor(candidate));
      }
      let tot = targetMs - startMs;
      if (!Number.isFinite(tot) || tot <= 0) {
        tot = 1000;
      }
      const plan = planMultiBar(tot, base.mb_bars||null, base.mb_ticks||null);
      record = { ...base, mode: "datetime", targetMs, start: startMs, startOverrideMs, startOverridePct,
        total0: tot, mb_plan: plan, triggers, doneSoundDataUrl, doneTts: f.doneTts.value || "",
        prestigeLevel: existing?.prestigeLevel || 0 };
    }
    if (editorSourceTemplate?.id) record.sourceTemplateId = editorSourceTemplate.id;
    record.completed = false;
    record.paused = false;
    record.pausedAt = null;
    record.leftWhenPaused = null;
    record._prevRem = remainingMs(record);
    const needsSaveChoice = existing && !useScheduleStart &&
      (record.mode === "duration" || (!f.startWhen.value && !f.startPct.value.trim()));
    if (needsSaveChoice) {
      const behavior = await chooseSaveAnimationBehavior();
      if (!behavior) return;
      applySaveAnimationBehavior(record, existing, behavior, now());
    }
    if (record.style === "pro"){
      if (templateAppearanceSource?.style === "pro") {
        record.splitStyles = structuredClone(templateAppearanceSource.splitStyles || PRO_SPLIT_STYLES);
        record.splitSettings = structuredClone(templateAppearanceSource.splitSettings || null);
      }
      ensureProSplitState(record);
    }
    if (timerChangedWhileEditing()) return;
    const i = timers.findIndex(x=>x.id===record.id);
    if (i>=0) timers[i] = { ...timers[i], _firedMap:{}, _kMap:{}, ...record };
    else timers.push(record);
    
    await updateAndSaveTimers();

    if (window.flutter_inappwebview) {
      const durationInSeconds = Math.round(remainingMs(record) / 1000);
      if (durationInSeconds > 0 && !record.paused) {
        const notificationId = stringToNotificationId(record.id);
        window.flutter_inappwebview.callHandler(
          'triggerNotification',
          notificationId,
          'Hyper Timer',
          'Your timer has finished!',
          durationInSeconds
        );
      }
    }

    if (editor.open) editor.close();
    } finally {
      timerSaveInProgress = false;
      $("#saveBtn").disabled = false;
    }
  });

  addBtn.addEventListener("click", ()=>openEditor(null,null));
  fab.addEventListener("click", ()=>openEditor(null,null));

  function updateProMultiBarNote(card, t){
    const note = card.querySelector('.split-note');
    if (!note) return;
    const plan = t.splitSettings?.multibar?.plan || t.mb_plan;
    if (!plan){
      note.textContent = 'Multi Bar';
      return;
    }
    const ticks = Array.isArray(plan.ticks) ? plan.ticks.join(' × ') : '';
    const parts = [];
    if (plan.bars) parts.push(`${plan.bars} bars`);
    if (ticks) parts.push(`${ticks} ticks`);
    if (plan.dtMs) parts.push(`${Math.round(plan.dtMs/1000)}s step`);
    note.textContent = parts.join(' • ') || 'Multi Bar';
  }

  function updateProLettersNote(card, t){
    const note = card.querySelector('.split-note');
    if (!note) return;
    const total = Math.max(1000, t.total0 || baseTotal(t));
    const lettersPlan = t.splitSettings?.letters || planLetters(total, t.letters_n||null);
    if (!lettersPlan){
      note.textContent = 'Letters';
      return;
    }
    const parts = [`${lettersPlan.n} letter${lettersPlan.n===1?'':'s'}`];
    if (lettersPlan.frameMs) parts.push(`${(lettersPlan.frameMs/1000).toFixed(2)}s/frame`);
    note.textContent = parts.join(' • ');
  }

  function updateProColorPreview(card, t, progress, accent=null){
    const preview = card.querySelector('.split-color-preview');
    if (!preview) return;
    const colorInfo = t.splitSettings?.color || {};
    const startHex = (colorInfo.start || t.color || "#6c7bff").toUpperCase();
    const endHex = (colorInfo.end || t.color2 || t.color || "#6c7bff").toUpperCase();
    const chips = preview.querySelectorAll('.split-color-chip');
    if (chips[0]) chips[0].textContent = startHex;
    if (chips[1]) chips[1].textContent = endHex;
    const activeAccent = accent || currentAccentColor({ ...t, style: "color" }, progress);
    if (activeAccent){
      preview.style.background = gradientBackgroundForAccent(activeAccent);
      preview.style.borderColor = rgbaString(activeAccent.rgb, activeAccent.isLight ? 0.28 : 0.36);
      preview.classList.toggle('light', activeAccent.isLight);
      preview.classList.toggle('dark', !activeAccent.isLight);
      preview.style.color = activeAccent.isLight ? '#05070b' : '#f7f8ff';
      chips.forEach(chip => {
        chip.style.background = activeAccent.isLight ? 'rgba(255,255,255,0.68)' : 'rgba(0,0,0,0.35)';
        chip.style.color = activeAccent.isLight ? '#05070b' : '#f7f8ff';
      });
    }
    const note = card.querySelector('.split-note');
    if (note) note.textContent = `${startHex} → ${endHex}`;
  }

  function createColorPreviewElement(){
    const preview = document.createElement("div");
    preview.className = "split-color-preview";
    const chips = document.createElement("div");
    chips.className = "split-color-chips";
    const startChip = document.createElement("span");
    startChip.className = "split-color-chip";
    const endChip = document.createElement("span");
    endChip.className = "split-color-chip";
    chips.append(startChip, endChip);
    preview.appendChild(chips);
    return preview;
  }

  function createTimerCard(t, splitStyle=null, nativeCard=null){
    const fallbackStyle = t.style || "bar";
    const displayStyle = splitStyle ? (splitStyle === "color" ? "color" : splitStyle) : fallbackStyle;
    const timerForVisual = displayStyle === (t.style || "") ? t : { ...t, style: displayStyle };
    const progress = visualProgress(t);

    const card = nativeCard?.dataset.id === String(t.id)
      && (nativeCard.dataset.proPart || null) === splitStyle
      && nativeCard.dataset.displayStyle === displayStyle
      ? nativeCard : document.createElement("div");
    if (card === nativeCard) {
      cardUpdateNodes.delete(card);
      card.replaceChildren();
    }
    card.className = "card";
    card.dataset.id = t.id;
    card.dataset.displayStyle = displayStyle;
    card.toggleAttribute("data-animation-stack", displayStyle === "multibar" && Array.isArray(t.stack?.items));
    card.dataset.placement = validFullscreenPlacement(t.fullscreenPlacement) || userPreferences.fullscreenPlacement || "default";
    card.dataset.fullscreenText = validFullscreenText(t.fullscreenText) || userPreferences.fullscreenText || "standard";
    if (splitStyle) card.dataset.proPart = splitStyle;

    const actions = document.createElement("div");
    actions.className = "actions";
    const pauseBtn = t.style === "wheel"
      ? (canUseWheel() ? `<button class="action-btn" data-act="pause" title="Pause Wheel playback">⏸</button>` : "")
      : (t.mode === "datetime" || t.mode === "smart" ? "" : `<button class="action-btn" data-act="pause" title="${t.paused?'Resume':'Pause'}">⏯︎</button>`);
    const fullscreenBtn = `<button class="action-btn" data-act="fullscreen" title="Fullscreen">⛶</button>`;
    actions.innerHTML = `${pauseBtn}${fullscreenBtn}<button class="action-btn" data-act="pin" title="${t.pinned ? "Unpin timer" : "Pin timer"}" aria-label="Pin timer" aria-pressed="${t.pinned === true}"><span class="timer-pin" aria-hidden="true"></span></button><button class="action-btn" data-act="duplicate" title="Duplicate timer" aria-label="Duplicate timer">⧉</button><button class="action-btn" data-act="prestige" title="Prestige">★</button><button class="action-btn" data-act="tplsave" title="Save template">⇪</button><button class="action-btn" data-act="edit" title="Edit">✎</button><button class="action-btn" data-act="delete" title="Delete">🗑</button>`;
    const fullscreenControls = effectiveFullscreenControls(t);
    actions.querySelectorAll("[data-act]").forEach(button => {
      if (!button.hasAttribute("aria-label")) button.setAttribute("aria-label", button.title);

      button.classList.toggle("fullscreen-visible", fullscreenControls.includes(button.dataset.act));
    });
    actions.querySelector('[data-act="fullscreen"]').addEventListener("contextmenu", async ev => {
      if (card.parentElement !== grid) return;
      ev.preventDefault();
      if (fallbackFullscreenCard === card) {
        deactivateFallbackFullscreen(card);
        returnToBoard();
        return;
      }
      if (activeNativeFullscreenElement() && !await exitNativeFullscreenIfActive()) return;
      if (!card.isConnected) return;
      if (!boardReturn) captureBoardPosition(card, "fullscreen");
      activateFallbackFullscreen(card);
    });
    card.appendChild(actions);

    const title = document.createElement("div");
    title.className="title";
    const dotEl = document.createElement("span");
    dotEl.className="dot";
    dotEl.dataset.role="accent-dot";
    title.appendChild(dotEl);
    const nameEl = document.createElement("span");
    nameEl.textContent = t.name || "Untitled";
    title.appendChild(nameEl);
    card.appendChild(title);

    const subt = document.createElement("div");
    const unitLabel = t.units==="custom" ? "Custom" : t.units.toUpperCase();
    let styleLabel;
    if (splitStyle){
      const baseLabel = PRO_SPLIT_LABELS[splitStyle] || splitStyle.toUpperCase();
      styleLabel = `Pro • ${baseLabel}`;
    } else {
      styleLabel = t.style === "pro" ? "PRO MODE"
        : (PRO_SPLIT_LABELS[fallbackStyle] || fallbackStyle).toUpperCase();
    }
    subt.className="subtitle";
    if (t.wheel?.marble) styleLabel = "MARBLE RACE";
    subt.textContent = (t.mode==="duration"?"Duration":(t.mode==="smart"?"Smart":"Target"))+" • "+styleLabel+" • "+unitLabel;
    card.appendChild(subt);

    const big = makeBig(t);

    if (displayStyle === "wheel") {
      actions.querySelector('[data-act="prestige"]')?.remove();
      if (!canUseWheel()) actions.querySelector('[data-act="tplsave"]')?.remove();
      if (canUseChanceTimer(t)) {
        if (wheelClient) wheelClient.attachWheel(card, () => openEditor(t.id), t.wheel?.marble);
        else loadWheelClient().then(client => {
          wheelClient = client;
          if (card.isConnected) client.attachWheel(card, () => openEditor(t.id), t.wheel?.marble);
        }).catch(() => { subt.textContent = "Wheel could not be loaded."; });
      } else subt.textContent = t.wheel?.marble ? "Marble Race is available to the owner." : "Sign in to use Wheel timers.";
    } else if (splitStyle === "color"){
      const preview = createColorPreviewElement();
      card.appendChild(preview);
      card.appendChild(big);
      const note = document.createElement("div");
      note.className = "split-note";
      card.appendChild(note);
    } else if (["ring","pie","multibar","letters"].includes(displayStyle)){
      const wrap = document.createElement("div"); wrap.className="canvaswrap";
      const cvs = makeCanvas(280); wrap.appendChild(cvs); card.appendChild(wrap);
      drawVisual(cvs, timerForVisual);
      card.appendChild(big);
      if (splitStyle){
        const note = document.createElement("div");
        note.className = "split-note";
        card.appendChild(note);
      }
    } else if (displayStyle === "bar"){
      card.appendChild(big);
      const bar = document.createElement("div");
      bar.className="progressbar";
      const fill = document.createElement("div");
      fill.style.background = timerForVisual.color;
      bar.appendChild(fill);
      card.appendChild(bar);
      fill.style.width = (progress*100).toFixed(2)+"%";
    } else {
      card.appendChild(big);
    }

    if (splitStyle === "multibar") updateProMultiBarNote(card, t);
    else if (splitStyle === "letters") updateProLettersNote(card, t);

    if (splitStyle === "color"){
      const colorTimer = timerForVisual.style === "color" ? timerForVisual : { ...timerForVisual, style: "color" };
      const accent = currentAccentColor(colorTimer, progress);
      updateProColorPreview(card, t, progress, accent);
      updateCardVisuals(card, colorTimer, accent);
    } else {
      const accent = currentAccentColor(timerForVisual, progress);
      updateCardVisuals(card, timerForVisual, accent);
    }

    const foot = document.createElement("div");
    foot.className="footer-row";
    const pill = document.createElement("button"); pill.type = "button"; pill.className="pill"; pill.dataset.role="accent-pill";
    pill.textContent="Copy remaining"; pill.addEventListener("click", ()=>{ const template = t.units==='custom'?resolveCustomFormatValue(t.format):null; navigator.clipboard?.writeText(fmt(remainingMs(t), t.units, t.ms==='on', template, t.name, t)); pill.textContent="Copied ✓"; setTimeout(()=>pill.textContent="Copy remaining", 900);});
    foot.appendChild(pill);

    const eta = document.createElement("span"); eta.className="note";
    if (t.mode==="datetime" || t.mode==="smart"){ const d=new Date(t.targetMs); eta.textContent="Ends "+d.toLocaleString(); }
    else { const d = new Date(t.start + (t.duration||0)); eta.textContent = "ETA " + d.toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}); }
    foot.appendChild(eta);
    if (timerLoopsEnabled(t) && t.mode === "datetime" && t.loopConfig && t.loopConfig.unit === "shortterm") {
      const nextShort = findNextShortTermOccurrence(t.loopConfig.events || [], now());
      const note = document.createElement("div");
      note.className = "loop-note";
      if (nextShort && Number.isFinite(nextShort.timestamp)) {
        note.innerHTML = `<strong>Next:</strong> ${escapeHtml(nextShort.event.label || "Event")} — ${escapeHtml(describeShortTermOccurrence(nextShort.event, nextShort.timestamp))}`;
      } else {
        note.textContent = "No upcoming short term events.";
      }
      foot.appendChild(note);
    }
    card.appendChild(foot);

    actions.addEventListener("click", async ev=>{
      const act = ev.target?.dataset?.act;
      if (!act) return;
      if (act==="pin"){
        t.pinned = t.pinned !== true;
        await updateAndSaveTimers();
      } else if (act==="pause"){
        if (t.style === "wheel") {
          if (!canUseChanceTimer(t)) return;
          const account = currentUser.id;
          try {
            wheelClient ??= await loadWheelClient();
            if (currentUser?.id !== account) return;
            await wheelClient.toggleWheelPlayback(t, account);
          } catch (error) { alert(error.message); }
          return;
        }
        const remNow = remainingMs(t);
        t.paused = !t.paused;
        if (t.paused){ t.pausedAt = Date.now(); t.leftWhenPaused = remNow; }
        else { const delta = Date.now() - (t.pausedAt||Date.now()); if (t.mode==="duration"){ t.start += delta; } else { t.targetMs += delta; } delete t.pausedAt; }
        await updateAndSaveTimers();
      } else if (act==="duplicate"){
        // Copy progress, pause state and fired reminders, but never share nested state.
        const copy = JSON.parse(JSON.stringify(t));
        copy.id = uid("t_");
        copy.name = `${t.name || "Untitled"} (copy)`;
        timers.push(copy);
        await updateAndSaveTimers();
        if (window.flutter_inappwebview && !copy.paused && !copy.completed) {
          const seconds = Math.round(remainingMs(copy) / 1000);
          if (seconds > 0) window.flutter_inappwebview.callHandler(
            'triggerNotification', stringToNotificationId(copy.id),
            'Hyper Timer', 'Your timer has finished!', seconds
          );
        }
      } else if (act==="fullscreen"){
        if (!activeNativeFullscreenElement() && !fallbackFullscreenCard) captureBoardPosition(card, "fullscreen");
        ev.preventDefault();
        const activeNative = activeNativeFullscreenElement();
        
        // If this card is in fallback fullscreen, exit it
        if (card.classList.contains("fullscreen-fallback")){
          deactivateFallbackFullscreen(card);
          returnToBoard();
          return;
        }
        
        // If this card is in native fullscreen, exit it
        if (activeNative === card){
          await exitNativeFullscreenIfActive();
          return;
        }
        
        // Native fullscreen can switch elements directly, without an exit round trip.
        if (fallbackFullscreenCard && fallbackFullscreenCard !== card){
          deactivateFallbackFullscreen(fallbackFullscreenCard);
        }
        
        // Try to enter native fullscreen for this card
        const success = await tryEnterNativeFullscreen(card);
        if (!success){
          if (activeNative) await exitNativeFullscreenIfActive();
          // Fallback to CSS fullscreen if native fails
          activateFallbackFullscreen(card);
        }
      } else if (act==="edit"){
        captureBoardPosition(card, "edit");
        openEditor(t.id);
      } else if (act==="delete"){
        if (confirm("Delete timer?")){
          try {
            archiveDeletedTimers([t]);
          } catch (error) {
            alert("Free up browser storage to keep a recovery copy before deleting.");
            return;
          }
          const newTimers = timers.filter(x=>x.id!==t.id);
          await updateAndSaveTimers(newTimers);
        }
      } else if (act==="prestige"){
        doPrestige(t);
        await updateAndSaveTimers();
      } else if (act==="tplsave"){
        try { await saveTemplateFromTimer(t); }
        catch (error) { alert(error.message); }
      }
    });

    return card;
  }

  function buildTimerCards(t, nativeCard=null){
    if (t.style === "pro"){
      ensureProSplitState(t);
      const splits = Array.isArray(t.splitStyles) && t.splitStyles.length ? t.splitStyles : PRO_SPLIT_STYLES;
      return splits.map(styleName => createTimerCard(t, styleName, nativeCard));
    }
    return [createTimerCard(t, null, nativeCard)];
  }

  function render(){
    $("#deletedOpen").hidden = !readDeletedTimers().length;
    const native = activeNativeFullscreenElement();
    const nativeCard = native?.parentElement === grid ? native : null;
    const active = fallbackFullscreenCard || nativeCard;
    const fullscreenCard = active?.parentElement === grid ? active : null;

    $("#pairOpen").hidden = !canPairFullscreenTimers();
    $("#pairOpen").disabled = timers.length < 2;
    const visible = [...timers].sort((a,b) =>
      Number(b.pinned === true) - Number(a.pinned === true) || remainingMs(a) - remainingMs(b)
    );
    const cards = visible.flatMap(timer => buildTimerCards(timer, nativeCard));
    const nativeIndex = cards.indexOf(nativeCard);
    if (nativeIndex !== -1) {
      // Removing or moving the native fullscreen element exits fullscreen.
      for (const child of [...grid.children]) {
        if (child !== nativeCard) child.remove();
      }
      nativeCard.before(...cards.slice(0, nativeIndex));
      nativeCard.after(...cards.slice(nativeIndex + 1));
    } else {
      grid.replaceChildren(...cards);
    }

    if (fullscreenCard && nativeIndex === -1) {
      const target = [...grid.children].find(card => card.dataset.id === fullscreenCard.dataset.id
        && card.dataset.proPart === fullscreenCard.dataset.proPart);
      if (target) activateFallbackFullscreen(target);
      else if (fallbackFullscreenCard) deactivateFallbackFullscreen();
    }

    if (pairScreen.open) renderPair();
  }

  function makeCanvas(size){ const cvs=document.createElement("canvas"); cvs.width=size*2; cvs.height=size*2; cvs.style.width="100%"; cvs.style.height="100%"; return cvs; }
  function makeBig(t){
    const big=document.createElement("div"); big.className="big";
    const span=document.createElement("span"); span.className="flip";
    const template = t.units==="custom" ? resolveCustomFormatValue(t.format) : null;
    const text = fmt(remainingForDisplay(t), t.units, t.ms==="on", template, t.name, t);
    span.textContent = text;
    
    if (t.units === "autopct") {
      span.classList.add("percent-countdown");
      const percentage = document.createElement("span");
      percentage.className = "fixed-percentage";
      percentage.dataset.widthSample = `(${(100).toFixed(percentageDigits(t.percentDigits))}%)`;
      percentage.append(document.createElement("span"));
      span.replaceChildren(document.createTextNode(""), percentage);
      updateCountdownText(span, text);
      updatePercentHover(span, t, userPreferences.percentHoverEnabled);
      span.addEventListener("pointerenter", () => updatePercentHover(span, t, userPreferences.percentHoverEnabled));
    }
    
    big.appendChild(span); return big;
  }
  
  function updateCountdownText(span, text) {
    const percentage = span.lastElementChild;
    if (!percentage) {
      span.textContent = text;
      return;
    }
    const split = text.lastIndexOf("(");
    span.firstChild.data = text.slice(0, split);
    percentage.firstElementChild.textContent = text.slice(split);
  }

  function percentageDigits(value) {
    return Math.min(6, Math.max(0, Math.trunc(Number(value) || 0)));
  }

  function updatePercentHover(span, timer, enabled) {
    if (!enabled) {
      delete span.dataset.nextPercent;
      return;
    }
    const value = calculateTimeToNextPercent(timer);
    if (span.dataset.nextPercent !== value) span.dataset.nextPercent = value;
  }

  function calculateTimeToNextPercent(t) {
    const total = t.total0 || baseTotal(t);
    const remaining = remainingMs(t);
    if (!Number.isFinite(total) || !Number.isFinite(remaining)) return "Next percentage unavailable";
    if (total <= 0 || remaining <= 0) return "Timer complete";

    const digits = percentageDigits(t.percentDigits);
    const scale = 10 ** digits;
    const displayed = Math.round(Math.max(0, (total - remaining) / total) * 100 * scale);
    const next = displayed + 1;
    // The displayed percentage rounds up at the half-point.
    const threshold = displayed === 100 * scale ? total : total * ((next - 0.5) / (100 * scale));
    const wait = Math.max(0, remaining - total + threshold);
    const destination = displayed === 100 * scale ? "until complete" : `to ${(next / scale).toFixed(digits)}%`;
    return `${t.paused ? "Paused · " : ""}${formatCountdown(wait)} ${destination}`;
  }

  function formatCountdown(wait) {
    const time = splitTime(Math.ceil(wait / 1000) * 1000);
    const parts = [];
    if (time.d) parts.push(`${time.d}d`);
    if (time.h) parts.push(`${time.h}h`);
    if (time.m) parts.push(`${time.m}m`);
    if (time.s || !parts.length) parts.push(`${time.s}s`);
    return parts.join(" ");
  }

  function drawVisual(cvs,t){
    const style=t.style;
    if (style !== "letters") {
      const bounds = cvs.parentElement.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const width = Math.max(1, Math.round(bounds.width * dpr));
      const height = Math.max(1, Math.round(bounds.height * dpr));
      // Cards draw once before insertion, when the wrapper has no layout yet.
      if (bounds.width > 0 && bounds.height > 0 && (cvs.width !== width || cvs.height !== height)) { cvs.width = width; cvs.height = height; }
      cvs.getContext("2d").clearRect(0, 0, cvs.width, cvs.height);
    }
    if (style==="ring") return drawRing(cvs,t);
    if (style==="pie") return drawPie(cvs,t);
    if (style==="letters") return drawLetters(cvs,t);
    if (style === "multibar") {
      if (!t.stack) return drawMultiBar(cvs, t);
      const duration = t.total0 || baseTotal(t);
      return drawCountdownStyle(cvs, t, clamp(1 - remainingMs(t) / duration, 0, 1), duration, style, true);
    }
  }
  function ringRadius(cvs, px){ const dpr=window.devicePixelRatio||1; return (px||10)*dpr; }
  function drawRing(cvs,t,phase=null,nextProgress=null){
    const ctx=cvs.getContext("2d"); const w=cvs.width,h=cvs.height; const dpr=window.devicePixelRatio||1; const size=Math.min(w,h);
    const cx=w/2, cy=h/2; const lw=ringRadius(cvs, t.ring_thickness||10);
    const expanded = !!cvs.closest("#pairCards");
    const rx = Math.max(1, (expanded ? w : size)/2-lw);
    const ry = Math.max(1, (expanded ? h : size)/2-lw);
    const p=phase ?? visualProgress(t); const start=-Math.PI/2;
    ctx.lineWidth=lw; ctx.strokeStyle='rgba(255,255,255,.08)'; ctx.beginPath(); ctx.ellipse(cx,cy,rx,ry,0,0,Math.PI*2); ctx.stroke();
    ctx.lineCap = nextProgress === null ? 'round' : 'butt';
    ctx.lineWidth=lw; ctx.strokeStyle=t.color;
    const end = start + p * Math.PI * 2;
    if (nextProgress > p) {
      ctx.save();
      ctx.globalAlpha *= STACK_PREVIEW_ALPHA;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, end, start + nextProgress * Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
    ctx.beginPath(); ctx.ellipse(cx,cy,rx,ry,0,start,end); ctx.stroke();
  }
  
  function planLetters(totalMs, nOverride=null){
    const MINN=1, MAXN=7;
    const total = Math.max(1, Math.round(totalMs));
    let chosenN;
    if (nOverride && Number.isFinite(+nOverride)){
      chosenN = clamp(+nOverride, MINN, MAXN);
    } else {
      chosenN = 1;
      for (let n=1; n<=MAXN; n++){
        const frames = Math.pow(26, n) - 1;
        const frameMs = total / frames;
        if (frameMs >= 1000) chosenN = n; else break;
      }
    }
    const frames = Math.pow(26, chosenN) - 1;
    const frameMs = total / frames;
    return { n: chosenN, frames, frameMs };
  }

  function ensureProSplitState(t){
    if (!t || t.style !== "pro") return t;
    const baseList = Array.isArray(t.splitStyles) ? t.splitStyles : [];
    const ordered = [];
    baseList.forEach(style => {
      if (PRO_SPLIT_STYLES.includes(style) && !ordered.includes(style)) ordered.push(style);
    });
    PRO_SPLIT_STYLES.forEach(style => {
      if (!ordered.includes(style)) ordered.push(style);
    });
    t.splitStyles = ordered;

    const total = Math.max(1000, t.total0 || baseTotal(t) || 1000);
    if (!t.mb_plan){
      t.mb_plan = planMultiBar(total, t.mb_bars||null, t.mb_ticks||null);
    }
    const lettersPlan = planLetters(total, t.letters_n || null);
    const startHex = normalizeColorString(t.color);
    const endHex = normalizeColorString(t.color2, startHex);

    t.splitSettings = {
      multibar: {
        plan: t.mb_plan,
        barsOverride: t.mb_bars ?? null,
        ticksOverride: t.mb_ticks ?? null
      },
      letters: lettersPlan,
      color: {
        start: startHex,
        end: endHex
      }
    };
    return t;
  }

  function lettersFromIndex(idx, n){
    const base = 26;
    const max = Math.pow(base, n) - 1;
    let x = Math.max(0, Math.min(idx, max));
    const chars = Array(n).fill(0);
    for (let i=n-1; i>=0; i--){
      chars[i] = x % base;
      x = Math.floor(x / base);
    }
    return chars.map(d => String.fromCharCode(65 + d)).join("");
  }

  function currentLetters(t){
    const total = t.total0 || baseTotal(t);
    const rem = Math.max(0, remainingMs(t));
    const elapsed = Math.max(0, total - rem);
    const plan = planLetters(Math.max(1000, total), t.letters_n||null);
    const F = Math.pow(26, plan.n) - 1;
    const idx = Math.min(F, Math.floor(elapsed / plan.frameMs));
    const text = (rem<=0) ? "Z".repeat(plan.n) : lettersFromIndex(idx, plan.n);
    return { text, plan };
  }
  
  function drawLetters(cvs,t){
    const dpr = window.devicePixelRatio||1;
    const wrap = cvs.parentElement;
    const card = wrap?.closest('.card');
    const isFS = card && (activeNativeFullscreenElement() === card || card.classList.contains('fullscreen-fallback'));
    // The wrapper's CSS owns layout in both modes. Never persist fullscreen
    // dimensions on the canvas or wrapper: those inline sizes survive exit.
    const availW = wrap.clientWidth || 280;
    const cssH = wrap.clientHeight || 280;

    const total = t.total0 || baseTotal(t);
    const rem = Math.max(0, remainingMs(t));
    const elapsed = Math.max(0, total - rem);

    const plan = planLetters(Math.max(1000, total), t.letters_n||null);
    const frameMs = plan.frameMs;

    const ctx = cvs.getContext('2d');
    const paired = !!card?.closest("#pairCards");
    if (paired && window.matchMedia("(max-width: 600px) and (orientation: portrait)").matches) {
      const letters = Array.from(currentLetters(t).text);
      const spacing = Math.min(cssH / Math.max(letters.length, 1), availW * .72);
      const bw = Math.round(availW * dpr), bh = Math.round(cssH * dpr);
      if (cvs.width !== bw || cvs.height !== bh) { cvs.width = bw; cvs.height = bh; }
      ctx.clearRect(0, 0, bw, bh);
      ctx.font = `bold ${spacing * .85 * dpr}px monospace`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = t.color || "#6c7bff";
      letters.forEach((letter, index) => ctx.fillText(letter, bw / 2,
        bh / 2 + (index - (letters.length - 1) / 2) * spacing * dpr));
      return;
    }

    const bw = Math.round(availW * dpr), bh = Math.round(cssH * dpr);
    if (cvs.width !== bw || cvs.height !== bh){ cvs.width = bw; cvs.height = bh; }

    const { text } = currentLetters(t);
    const w = cvs.width, h = cvs.height;
    const fontFamily = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace';
    const expanded = isFS || paired;
    const subanimation = normalizeSubanimation(t.lettersSubanimation);
    const showSubanimation = frameMs > 1000 && rem > 0 && subanimation !== "none";
    const captionSize = Math.max(12, Math.min(20, cssH * .06)) * dpr;
    const subanimationTop = h - subanimationHeight(cvs, subanimation) - 16 * dpr - captionSize;
    const letterHeight = expanded && frameMs > 1000 && subanimation !== "none" ? Math.max(1, subanimationTop) : h;
    const pad = Math.max(16, Math.floor(cssH * (isFS ? 0.02 : 0.12))) * dpr;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    ctx.clearRect(0,0,w,h);
    ctx.textAlign = 'center';
    ctx.textBaseline = expanded ? 'alphabetic' : 'middle';
    ctx.font = `100px ${fontFamily}`;
    const width = ctx.measureText("W".repeat(plan.n)).width;
    let size = Math.min(Math.floor(cssH * (paired ? .84 : isFS ? 1.25 : .36)) * dpr,
      100 * Math.max(1, w - pad * 2) / width);
    if (expanded) {
      const metrics = ctx.measureText(alphabet);
      const inkHeight = metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent;
      if (inkHeight > 0) size = Math.min(size, 100 * Math.max(1, letterHeight - 4*dpr) / inkHeight);
    }
    ctx.font = `${Math.max(1, Math.floor(size))}px ${fontFamily}`;
    let baseline = letterHeight / 2;
    if (expanded) {
      const metrics = ctx.measureText(alphabet);
      baseline += ((metrics.actualBoundingBoxAscent || 0) - (metrics.actualBoundingBoxDescent || 0)) / 2;
    }
    ctx.fillStyle = t.color || '#6c7bff';
    ctx.fillText(text, w/2, baseline);

    if (showSubanimation){
      const intoFrame = elapsed % frameMs;
      const waitUntilStart = Math.max(0, rem - total);
      const waitUntilNextLetter = Math.min(rem, waitUntilStart + frameMs - intoFrame);
      const settings = subanimationAppearance(t, {
        ring_thickness: Math.min(5, t.ring_thickness || 5), mb_bars: t.mb_bars, mb_ticks: t.mb_ticks,
        ...t.lettersSubanimationSettings
      });
      drawSubanimation(cvs, settings, intoFrame / frameMs, subanimation, frameMs);
      ctx.font = `600 ${captionSize}px system-ui`;
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.fillStyle = "#e8e9ee";
      ctx.fillText(`Next letter in ${formatCountdown(waitUntilNextLetter)}`, w / 2, subanimationTop + captionSize);
    }
  }

  function normalizeSubanimation(style) {
    return ["none", "ring", "pie", "multibar", "color", "pro"].includes(style) ? style : "bar";
  }

  function subanimationHeight(cvs, style) {
    const dpr = window.devicePixelRatio || 1;
    return style === "bar" || style === "color"
      ? Math.max(10 * dpr, Math.round(cvs.height * .04))
      : Math.max(1, Math.round(Math.min(cvs.width, cvs.height) * .22));
  }

  function subanimationAppearance(parent, settings) {
    return { color: parent.color || "#6c7bff", color2: parent.color2, ...settings };
  }

  const subanimationCanvases = new WeakMap();
  function drawSubanimation(cvs, t, phase, style, duration) {
    style = normalizeSubanimation(style);
    if (style === "none") return;
    const dpr = window.devicePixelRatio || 1;
    const ctx = cvs.getContext("2d");
    const { width, height } = cvs;
    const barH = subanimationHeight(cvs, style);
    const pad = Math.max(10 * dpr, Math.round(width * .04));
    const y = height - barH - 10 * dpr;
    const available = Math.max(0, width - pad * 2);
    const innerWidth = Math.round(style === "ring" || style === "pie" ? Math.min(available, barH) : available);
    if (!innerWidth || y < 0) return;
    let inner = subanimationCanvases.get(cvs);
    if (!inner) {
      inner = document.createElement("canvas");
      subanimationCanvases.set(cvs, inner);
    }
    if (inner.width !== innerWidth || inner.height !== barH) {
      inner.width = innerWidth;
      inner.height = barH;
    }
    inner.getContext("2d").clearRect(0, 0, inner.width, inner.height);
    drawCountdownStyle(inner, t, phase, duration, style, false);
    ctx.drawImage(inner, (width - inner.width) / 2, y);
  }
  
  function drawWheelCountdown(cvs, timer, duration, remaining, style) {
    const dpr = window.devicePixelRatio || 1;
    const width = Math.round(cvs.clientWidth * dpr);
    const height = Math.round(cvs.clientHeight * dpr);
    if (!width || !height) return;
    if (cvs.width !== width || cvs.height !== height) {
      cvs.width = width;
      cvs.height = height;
    }
    cvs.getContext("2d").clearRect(0, 0, width, height);
    const phase = clamp(1 - remaining / duration, 0, 1);
    const settings = subanimationAppearance(timer, timer.wheel?.countdownSettings);
    drawCountdownStyle(cvs, settings, phase, duration, style, true);
  }

  const STACK_PREVIEW_ALPHA = .32;
  const stackCanvases = new WeakMap();
  function planAnimationStack(stack, duration) {
    const items = stack.items.slice(0, STACK_ITEM_LIMIT);
    const steps = clamp(Math.round(Math.pow(Math.max(1, duration / 1000), 1 / Math.max(1, items.length))), 8, 40);
    let frames = 1;
    const panels = items.map((item, index) => {
      const nested = item?.style === "multibar" && Array.isArray(item.settings?.stack?.items)
        ? planAnimationStack(item.settings.stack, duration) : null;
      const letters = item?.style === "letters" ? planLetters(duration, item.settings?.letters_n) : null;
      const radix = !item || item.style === "none" ? 1 : nested?.frames ?? (letters ? letters.frames + 1 : steps);
      const panel = { item, nested, letters, radix, stride: frames, stepped: index > 0 };
      frames *= radix;
      return panel;
    });
    return { frames, panels };
  }

  function stackPanelDigit(units, { radix, stride, stepped }, inheritedStep = false) {
    const position = units / stride;
    return (stepped || inheritedStep ? Math.floor(position) : position) % radix;
  }

  function drawAnimationStack(cvs, settings, phase, duration, plan = planAnimationStack(settings.stack, duration),
    units = clamp(phase, 0, 1) * plan.frames, inheritedStep = false) {
    const { stack } = settings;
    const { panels: entries, frames } = plan;
    const items = entries;
    if (!items.length) return;
    const columns = stack.layout === "horizontal" ? items.length
      : stack.layout === "grid" ? clamp(Math.trunc(+stack.columns) || 1, 1, items.length) : 1;
    const rows = Math.ceil(items.length / columns);
    const gap = Math.max(0, Math.min((window.devicePixelRatio || 1) * (Number(stack.gap) || 0),
      cvs.width / columns / 3, cvs.height / rows / 3));
    const width = Math.floor((cvs.width - (columns - 1) * gap) / columns);
    const height = Math.floor((cvs.height - (rows - 1) * gap) / rows);
    if (width < 1 || height < 1) return;
    const panels = stackCanvases.get(cvs) || [];
    stackCanvases.set(cvs, panels);
    const ctx = cvs.getContext("2d");
    for (const [index, entry] of entries.entries()) {
      const { item, nested, letters, radix, stride } = entry;
      if (!item || !KNOWN_ANIMATION_STYLES.includes(item.style)) continue;
      const panel = panels[index] ??= document.createElement("canvas");
      if (panel.width !== width) panel.width = width;
      if (panel.height !== height) panel.height = height;
      panel.getContext("2d").clearRect(0, 0, width, height);
      const appearance = subanimationAppearance(settings, { stack: null, ...item.settings });
      // The letter changes on a carry, but its subanimation fills between carries.
      const stepped = entry.stepped || inheritedStep;
      const digit = letters ? (units / stride) % radix : stackPanelDigit(units, entry, inheritedStep);
      const panelPhase = phase >= 1 ? 1 : Math.min(1, digit / (letters ? letters.frames : radix));
      const cycleDuration = duration * (radix * stride / frames);
      const nextPhase = stepped && phase < 1 ? ((digit + 1) % radix) / radix : null;
      if (nested) drawAnimationStack(panel, appearance, panelPhase, cycleDuration, nested, digit, stepped);
      else drawCountdownStyle(panel, appearance, panelPhase, cycleDuration, item.style, true,
        letters?.n, nextPhase);
      ctx.drawImage(panel, (index % columns) * (width + gap), Math.floor(index / columns) * (height + gap));
    }
    panels.length = items.length;
  }

  function drawCountdownStyle(cvs, settings, phase, duration, style, allowLetters, stackLettersCount = null, nextPhase = null) {
    const ctx = cvs.getContext("2d");
    const { width, height } = cvs;
    const dpr = window.devicePixelRatio || 1;
    const ease = Object.hasOwn(easings, settings.ease) ? easings[settings.ease] : easings.linear;
    const color = settings.color;
    const nextProgress = nextPhase === null ? null : ease(nextPhase);
    if (style === "ring") {
      const ring_thickness = Math.min(settings.ring_thickness || 5, Math.min(width, height) / (3 * dpr));
      return drawRing(cvs, { color, ring_thickness }, ease(phase), nextProgress);
    }
    if (style === "pie") return drawPie(cvs, { color }, ease(phase), nextProgress);
    if (style === "none") return;
    if (style === "multibar") {
      if (Array.isArray(settings.stack?.items)) return drawAnimationStack(cvs, settings, phase, duration);
      return drawMultiBar(cvs, { ...settings, total0: duration }, phase);
    }

    if (style === "pro") {
      const parts = PRO_SPLIT_STYLES.filter(part => allowLetters || part !== "letters");
      const gap = Math.min(8, Math.floor(width / 24));
      const column = Math.floor((width - gap * (parts.length - 1)) / parts.length);
      if (column < 1) return;
      let panel = subanimationCanvases.get(cvs);
      if (!panel) {
        panel = document.createElement("canvas");
        subanimationCanvases.set(cvs, panel);
      }
      if (panel.width !== column || panel.height !== height) {
        panel.width = column;
        panel.height = height;
      }
      for (const [index, part] of parts.entries()) {
        const panelContext = panel.getContext("2d");
        panelContext.clearRect(0, 0, column, height);
        drawCountdownStyle(panel, { ...settings, stack: null }, phase, duration, part, allowLetters);
        ctx.drawImage(panel, index * (column + gap), 0);
      }
      return;
    }

    if (style === "letters") {
      const plan = planLetters(duration, stackLettersCount ?? settings.letters_n);
      const frame = phase * plan.frames;
      const nestedStyle = normalizeSubanimation(settings.lettersSubanimation ?? "none");
      const showNested = plan.frameMs > 1000 && phase < 1 && nestedStyle !== "none";
      const letterHeight = showNested ? height - subanimationHeight(cvs, nestedStyle) - 12 * dpr : height;
      ctx.font = `700 ${Math.max(1, Math.min(letterHeight * .7, width / plan.n))}px monospace`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = color;
      ctx.fillText(lettersFromIndex(Math.floor(frame + 1e-9), plan.n), width / 2, Math.max(0, letterHeight) / 2, width);
      if (showNested) {
        const nestedSettings = subanimationAppearance(settings, settings.lettersSubanimationSettings);
        drawSubanimation(cvs, nestedSettings, frame % 1, nestedStyle, plan.frameMs);
      }
      return;
    }

    ctx.fillStyle = "rgba(255,255,255,.12)";
    ctx.fillRect(0, 0, width, height);
    const progress = ease(phase);
    ctx.fillStyle = style === "color" ? currentAccentColor({ ...settings, style }, progress).css : color;
    if (style === "bar" && nextProgress > progress) {
      ctx.save();
      ctx.globalAlpha *= STACK_PREVIEW_ALPHA;
      ctx.fillRect(width * progress, 0, width * (nextProgress - progress), height);
      ctx.restore();
    }
    ctx.fillRect(0, 0, style === "color" ? width : width * progress, height);
  }

  function drawPie(cvs,t,phase=null,nextProgress=null){
    const ctx=cvs.getContext("2d"); const w=cvs.width,h=cvs.height; const dpr=window.devicePixelRatio||1; const size=Math.min(w,h); const cx=w/2, cy=h/2; const R=Math.max(0, size/2-4*dpr);
    const p=phase ?? visualProgress(t); const start=-Math.PI/2; const end=start+p*Math.PI*2;
    ctx.fillStyle='rgba(255,255,255,.06)'; ctx.beginPath(); ctx.arc(cx,cy,R,0,Math.PI*2); ctx.fill();
    ctx.fillStyle=t.color;
    if (nextProgress > p) {
      ctx.save();
      ctx.globalAlpha *= STACK_PREVIEW_ALPHA;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, R, end, start + nextProgress * Math.PI * 2);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
    ctx.beginPath(); ctx.moveTo(cx,cy); ctx.arc(cx,cy,R,start,end); ctx.closePath(); ctx.fill();
  }

  function drawMultiBar(cvs,t,phase=null){
    const ctx=cvs.getContext('2d'); const w=cvs.width,h=cvs.height; const dpr=window.devicePixelRatio||1;
    const pad = phase === null ? 16*dpr : Math.min(16*dpr, Math.min(w, h) * .15);
    const plan = t.mb_plan || planMultiBar(Math.max(1000, t.total0 || baseTotal(t)), t.mb_bars||null, t.mb_ticks||null);
    const bars = plan.bars, ticks = plan.ticks, dt = plan.dtMs;
    const areaW = Math.max(0, w - pad*2);
    const barH=Math.max(0, h-pad*2)/bars * .68, gap=Math.max(0, h-pad*2)/bars * .32;

    const total = t.total0 || baseTotal(t);
    const elapsed = phase === null ? Math.max(0, total - Math.max(0, remainingMs(t))) : total * phase;
    const units = elapsed / dt;

    let div = 1;
    for (let i=0;i<bars;i++){
      const y = pad + i*(barH+gap);
      const base = ticks[i];
      const u = units / div;
      const completed = Math.floor(u) % base;
      const partial = (i===0) ? (u - Math.floor(u)) : 0;
      const prog = (completed + partial) / base;
      ctx.fillStyle='rgba(255,255,255,.08)'; roundRect(ctx, pad, y, areaW, barH, 8*dpr, true, false);
      ctx.fillStyle = t.color; roundRect(ctx, pad, y, areaW*prog, barH, 8*dpr, true, false);
      ctx.fillStyle='rgba(255,255,255,.10)'; const segW = areaW/base;
      for (let k=1;k<base;k++){ const x=pad + segW*k; ctx.fillRect(x-1, y, 2, barH); }
      div *= base;
    }
  }
  function roundRect(ctx,x,y,w,h,r,fill,stroke){ if(w<0) return; if(r>w/2) r=w/2; if(r>h/2) r=h/2; ctx.beginPath(); ctx.moveTo(x+r,y); ctx.arcTo(x+w,y,x+w,y+h,r); ctx.arcTo(x+w,y+h,x,y+h,r); ctx.arcTo(x,y+h,x,y,r); ctx.arcTo(x,y,x+w,y,r); if(fill) ctx.fill(); if(stroke) ctx.stroke(); }

  function doPrestige(t){
    const rem = Math.max(0, remainingMs(t));
    const nowTs = Date.now();
    if (t.mode === "duration"){
      t.start = nowTs;
      t.duration = rem;
      t.total0 = rem;
    } else {
      t.start = nowTs;
      t.total0 = Math.max(0, (t.targetMs||0) - nowTs);
      delete t.startOverrideMs;
      delete t.startOverridePct;
    }
    t.mb_plan = planMultiBar(Math.max(1000, t.total0), t.mb_bars||null, t.mb_ticks||null);
    t.prestigeLevel = (t.prestigeLevel||0) + 1;
    t.loopCount = 0;
  }

  function escapeHtml(str){ return String(str).replace(/[&<>"']/g, s=>({"&":"&amp;","<":"&lt;",">":"&gt;","'":"&#39;"}[s])); }

  // Render replaces cards or clears their cached children when reusing a fullscreen card.
  const cardUpdateNodes = new WeakMap();
  function getCardUpdateNodes(card){
    let nodes = cardUpdateNodes.get(card);
    if (!nodes){
      nodes = {
        txt: card.querySelector('.big .flip'),
        fill: card.querySelector('.progressbar > div'),
        cvs: card.querySelector('canvas'),
        flipTimeout: null
      };
      cardUpdateNodes.set(card, nodes);
    }
    return nodes;
  }

  function groupTimerCards(grid){
    const groups = new Map();
    grid.querySelectorAll('.card[data-id]').forEach(card => {
      const id = card.dataset.id;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(card);
    });
    return groups;
  }

  function tick(){
    const cardsById = groupTimerCards(grid);
    const pair = typeof pairScreen !== "undefined" && pairScreen.open ? groupTimerCards(pairCards) : null;
    const fullscreenCard = activeNativeFullscreenElement() || fallbackFullscreenCard;
    const finishedToDelete = [];
    let completedAny = false;
    timers.forEach(t=>{
      if (t.style === "pro") ensureProSplitState(t);
      const cards = cardsById.get(String(t.id));
      if (!cards?.length) return;
      if (t.style === "wheel") {
        if (canUseChanceTimer(t)) wheelClient?.updateWheels([...cards, ...(pair?.get(String(t.id)) || [])], t, currentUser.id, drawWheelCountdown,
          (userPreferences.wheelOddsOverrides && t.wheel?.oddsTransition || userPreferences.wheelOddsDefault) !== "instant");
        return;
      }
      const template = t.units==="custom" ? resolveCustomFormatValue(t.format) : null;
      const newTxt = fmt(remainingForDisplay(t), t.units, t.ms==="on", template, t.name, t);
      const progress = visualProgress(t);

      [...cards, ...(pair?.get(String(t.id)) || [])].forEach(card => {
        // Keep reminder/completion processing below active for every timer.
        if (fullscreenCard && card !== fullscreenCard && !(pair && card.parentElement === pairCards)) return;
        const nodes = getCardUpdateNodes(card);
        const { txt } = nodes;
        if (txt?.dataset?.nextPercent !== undefined && txt.matches(":hover")) updatePercentHover(txt, t, true);
        if (txt && txt.textContent !== newTxt){
          updateCountdownText(txt, newTxt);
          txt.style.transform = "perspective(400px) rotateX(16deg)";
          clearTimeout(nodes.flipTimeout);
          nodes.flipTimeout = setTimeout(()=>txt.style.transform = "perspective(400px) rotateX(0deg)", 120);
        }

        const displayStyle = card.dataset.displayStyle || t.style || "bar";
        const timerForVisual = displayStyle === (t.style || "") ? t : { ...t, style: displayStyle };

        if (displayStyle === "bar"){
          const { fill } = nodes;
          const width = (progress*100).toFixed(2)+"%";
          if (fill && fill.style.width !== width) fill.style.width = width;
          if (fill && pair && card.parentElement === pairCards && fill.style.getPropertyValue("--pair-progress") !== width) {
            fill.style.setProperty("--pair-progress", width);
          }
        } else if (["ring","pie","multibar","letters"].includes(displayStyle)){
          const { cvs } = nodes;
          if (cvs) drawVisual(cvs, timerForVisual);
          if (card.dataset.proPart === "multibar") updateProMultiBarNote(card, t);
          if (card.dataset.proPart === "letters") updateProLettersNote(card, t);
        }

        let accentTimer = timerForVisual;
        let accent;
        if (card.dataset.proPart === "color"){
          accentTimer = timerForVisual.style === "color" ? timerForVisual : { ...timerForVisual, style: "color" };
          accent = currentAccentColor(accentTimer, progress);
          updateProColorPreview(card, t, progress, accent);
        } else {
          accent = currentAccentColor(accentTimer, progress);
        }
        updateCardVisuals(card, accentTimer, accent);
      });

      const prevRem = t._prevRem ?? remainingMs(t);
      const rem = remainingMs(t); const total = t.total0 || baseTotal(t);
      t._firedMap = t._firedMap || {}; t._kMap = t._kMap || {};
      const ePrev = Math.max(0, total - prevRem); const eNow = Math.max(0, total - rem);
      (t.triggers||[]).forEach(tr=>{
        if (tr.type==="percent"){ if (crossedPct(ePrev, eNow, total, tr.valuePercent) && !t._firedMap[tr.id]){ fireAction(t,tr,rem,total); t._firedMap[tr.id]=true; } }
        else if (tr.type==="time"){ if (crossedTime(prevRem, rem, tr.valueTime) && !t._firedMap[tr.id]){ fireAction(t,tr,rem,total); t._firedMap[tr.id]=true; } }
        else if (tr.type==="interval"){ const intMs=(tr.intervalSec*1000)||1000; const kPrev=Math.floor(ePrev/intMs), kNow=Math.floor(eNow/intMs); const last=t._kMap[tr.id]??0; if (kNow>last){ const quantRem = total - kNow*intMs; fireAction(t,tr,Math.max(0,quantRem),total); t._kMap[tr.id]=kNow; } }
      });

      if (rem <= 0 && !t.completed && !t.paused && (!currentUser || verifiedTimerBoard)){
        t.completed = true;
        if (t.doneSoundDataUrl) playDataUrl(t.doneSoundDataUrl); else tone(990,.25);
        if (t.doneTts) speak(fillTokens(t.doneTts, 0, total, t));
        const restarted = handleLoopRestart(t, total);
        const autoDelete = typeof t.autoDeleteOnFinish === "boolean"
          ? t.autoDeleteOnFinish : userPreferences.autoDeleteOnFinish;
        if (!restarted && autoDelete) {
          finishedToDelete.push(t);
        }
        completedAny = true;
      }
      t._prevRem = timerLoopsEnabled(t) ? remainingMs(t) : rem;
    });
    if (completedAny) {
      let nextTimers = timers;
      if (finishedToDelete.length) {
        try {
          archiveDeletedTimers(finishedToDelete);
          const ids = new Set(finishedToDelete.map(timer => timer.id));
          nextTimers = timers.filter(timer => !ids.has(timer.id));
        } catch (error) {
          console.warn("Finished timers were kept because recovery storage was unavailable.", error);
        }
      }
      updateAndSaveTimers(nextTimers, { automatic: true })
        .catch(error => console.error("Could not save timer completion.", error));
    }
    updateScreenAwake();
    const minTick = timers.length ? Math.min(...timers.map(t=> +t.tick || 100), 100) : 100;
    setTimeout(()=> requestAnimationFrame(tick), clamp(minTick, 16, 250));
  }

  if (settingsBtn) settingsBtn.addEventListener('click', () => openSettingsDialog());
  settingsSaveAnimation.addEventListener("change", handlePreferenceFieldChange);
  settingsAutoDelete.addEventListener("change", handlePreferenceFieldChange);
  $("#settingsWheelOddsDefault").addEventListener("change", handlePreferenceFieldChange);
  $("#settingsWheelOddsOverrides").addEventListener("change", handlePreferenceFieldChange);
  if (settingsDefaultStyle) settingsDefaultStyle.addEventListener('change', handlePreferenceFieldChange);
  if (settingsDefaultUnits) settingsDefaultUnits.addEventListener('change', handlePreferenceFieldChange);
  if (settingsAutoUnitsMode) settingsAutoUnitsMode.addEventListener('change', handlePreferenceFieldChange);
  if (settingsCustomFormat) settingsCustomFormat.addEventListener('input', handlePreferenceFieldChange);
  if (settingsLoopsToggle) settingsLoopsToggle.addEventListener('change', () => {
    if (!userCanAccessLoopsFeature()) {
      settingsLoopsToggle.checked = false;
      return;
    }
    const pending = sanitizePreferences({ ...userPreferences, loopsEnabled: settingsLoopsToggle.checked });
    applyPreferencesToState(pending);
  });
  
  $("#settingsFullscreenOpen").addEventListener("click", () => {
    refreshFullscreenControls();
    $("#globalFullscreenPlacement").value = userPreferences.fullscreenPlacement || "default";
    $("#globalFullscreenText").value = userPreferences.fullscreenText || "standard";
    previewFullscreenLayout();
    $("#fullscreenSettingsDialog").showModal();
  });
  document.querySelectorAll("[data-close-fullscreen]").forEach(button => {
    button.addEventListener("click", () => document.getElementById(button.dataset.closeFullscreen).close());
  });

  $("#settingsFullscreenControls").addEventListener("change", async () => {
    applyPreferencesToState({ ...userPreferences, fullscreenControls: readFullscreenControls($("#settingsFullscreenControls")) });
    try { await pushPreferencesToCloud(); }
    catch (error) { console.warn("Full-screen preferences are saved on this device.", error); }
  });
  $("#timerFullscreenControls").addEventListener("change", () => {
    hasTimerFullscreenOverride = true;
  });

  if (settingsPercentHover) settingsPercentHover.addEventListener('change', () => {
    const pending = sanitizePreferences({ ...userPreferences, percentHoverEnabled: settingsPercentHover.checked });
    applyPreferencesToState(pending);
  });
  f.loopStartBehavior.addEventListener("change", updateLoopStartFields);
  if (f.loopEnabled) f.loopEnabled.addEventListener('change', () => {
    updateLoopingFieldsForMode();
    updateShortTermSummary();
  });
  if (f.loopUnit) f.loopUnit.addEventListener('change', () => {
    updateLoopingFieldsForMode();
    if (!suppressLoopUnitChange && f.loopUnit.value === "shortterm") {
      openShortTermDialog({ autoCreate: shortTermEventsDraft.length === 0 });
    }
  });
  if (f.loopInterval) {
    ["input", "change"].forEach(eventName => {
      f.loopInterval.addEventListener(eventName, () => updateWeeklyStartControls());
    });
  }
  if (f.loopMonthlyMode) f.loopMonthlyMode.addEventListener('change', updateLoopingMonthlyModeFields);
  if (f.loopShortTermEditBtn) f.loopShortTermEditBtn.addEventListener('click', () => {
    openShortTermDialog({ autoCreate: shortTermEventsDraft.length === 0 });
  });
  if (addShortTermWeeklyBtn) addShortTermWeeklyBtn.addEventListener('click', () => {
    shortTermDialogEvents.push(createDefaultShortTermEvent("weekly"));
    renderShortTermEventList();
  });
  if (addShortTermSingleBtn) addShortTermSingleBtn.addEventListener('click', () => {
    shortTermDialogEvents.push(createDefaultShortTermEvent("single"));
    renderShortTermEventList();
  });
  if (saveShortTermEventsBtn) saveShortTermEventsBtn.addEventListener('click', handleShortTermSave);
  if (shortTermDialog) {
    shortTermDialog.addEventListener('close', () => {
      shortTermDialogEvents = [];
      if (shortTermEventsList) shortTermEventsList.innerHTML = "";
      if (shortTermEventsEmpty) shortTermEventsEmpty.classList.remove("invisible");
    });
  }
  if (settingsDefaultsSaveBtn) settingsDefaultsSaveBtn.addEventListener('click', async () => {
    await handlePreferencesSave();
  });
  if (settingsLoginBtn) settingsLoginBtn.addEventListener('click', () => {
    closeSettingsDialog();
    openAuthDialog(false);
  });
  if (settingsSignupBtn) settingsSignupBtn.addEventListener('click', () => {
    closeSettingsDialog();
    openAuthDialog(true);
  });
  if (settingsLogoutBtn) settingsLogoutBtn.addEventListener('click', handleLogout);
  settingsSyncBtn.addEventListener("click", () => syncTimers({ includePreferences: true }));
  $("#syncRecoveryBtn").addEventListener("click", () => {
    if (!currentUser) return;
    const history = JSON.parse(localStorage.getItem(syncStorageKey("recovery", currentUser.id)) || "[]");
    const key = event => new Date(event.savedAt).toISOString().replace(/[:.]/g, "-");
    const item = history[Number($("#syncRecoveryVersion").value)];
    if (!item) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(item.timers, null, 2)], { type: "application/json" }));
    const link = Object.assign(document.createElement("a"), { href: url, download: `hyper-timers-recovery-${key(item)}.json` });
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  window.addEventListener("online", () => syncTimers().then(() => refreshSmartTimers()));
  setInterval(async () => {
    if (!currentUser?.agentConnections || !verifiedTimerBoard || syncInFlight || editor.open || !navigator.onLine) return;
    const account = currentUser.id;
    const epoch = timerSyncEpoch;
    try {
      if (await cloud.boardRevisionChanged() && !editor.open && account === currentUser?.id && epoch === timerSyncEpoch) {
        await syncTimers();
      }
    } catch { /* The next check or manual sync can retry. */ }
  }, 30_000);
  let hiddenWheelChecks;
  document.addEventListener("visibilitychange", () => {
    clearInterval(hiddenWheelChecks);
    if (document.hidden) {
      // Browser animation frames stop in background tabs. Keep collecting Wheel results separately.
      hiddenWheelChecks = setInterval(() => {
        if (canUseWheel()) wheelClient?.collectWheelResults(timers.filter(canUseChanceTimer), currentUser.id);
      }, 1000);
    } else if (currentUser) {
      if (canUseWheel() && timers.some(timer => timer.style === 'wheel' && timer.wheel)) {
        wheelClient?.refreshWheelPlayback(currentUser.id);
      }
      syncTimers().then(() => refreshSmartTimers());
    }
  });
  if (settingsDialog) settingsDialog.addEventListener('close', () => {
    if (settingsBtn) settingsBtn.setAttribute('aria-expanded', 'false');
  });
  tplBtn.addEventListener("click", ()=> openTemplateMenu());
  $("#templateClose").addEventListener("click", () => $("#templateLibrary").close());
  $("#templateLibrary").addEventListener("close", () => tplBtn.setAttribute("aria-expanded", "false"));
  $("#templateNew").addEventListener("click", () => {
    openEditor(null, { style: "bar", color: "#6c7bff", units: "auto" }, true);
    $("#dialogTitle").textContent = "New Template";
    $("#saveBtn").textContent = "Save template";
    $("#saveTplCopy").hidden = true;
  });
  $("#authModeSwitch").addEventListener('click', (e) => {
    e.preventDefault();
    const isSignUp = $("#authTitle").textContent === "Log In";
    openAuthDialog(isSignUp);
  });
  $("#authSubmitBtn").addEventListener('click', handleAuthSubmit);
  if (authDialog) authDialog.addEventListener('close', resetAuthDialogState);

  document.querySelectorAll('[data-close-dialog="syncRecoveryDialog"]').forEach(button => {
    button.addEventListener("click", () => $("#syncRecoveryDialog").close());
  });
  $("#syncRecoveryOpen").addEventListener("click", () => $("#syncRecoveryDialog").showModal());
  const importButton = $("#importBtn");
  importButton.addEventListener("click", () => importInput.click());
  exportBtn.addEventListener("click", () => {
    const snapshot = { format: "hypertimer-backup", version: 1, savedAt: new Date().toISOString(),
      timers, templates, preferences: sanitizePreferences(userPreferences) };
    const url = URL.createObjectURL(new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" }));
    Object.assign(document.createElement("a"), { href: url, download: `hypertimer-backup-${snapshot.savedAt.slice(0, 10)}.json` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  importInput.addEventListener("change", async () => {
    const file = importInput.files[0];
    if (!file) return;
    importButton.disabled = true;
    const owner = currentUser?.id;
    let previous;
    try {
      const data = JSON.parse(await file.text());
      if (currentUser?.id !== owner) throw new Error("Account changed during import");
      const validList = list => Array.isArray(list) && list.every(item => item && typeof item.id === "string")
        && new Set(list.map(item => item.id)).size === list.length;
      const legacy = validList(data);
      if (!legacy && (data?.format !== "hypertimer-backup" || data.version !== 1
        || !validList(data.timers) || !validList(data.templates)
        || !data.preferences || typeof data.preferences !== "object" || Array.isArray(data.preferences))) {
        throw new Error("Choose a valid HyperTimer backup or timer export.");
      }
      const next = (legacy ? data : data.timers).map(migrateTimer);
      previous = { templates, preferences: userPreferences, timers };
      if (!legacy) {
        templates = data.templates.map(migrateTemplate);
        saveTemplates();
        applyPreferencesToState(sanitizePreferences(data.preferences), { save: true });
      }
      await updateAndSaveTimers(next);
      if (!legacy && currentUser?.id === owner && currentUser) {
        try { await pushPreferencesToCloud(); }
        catch (error) { console.warn("Imported preferences were saved on this device.", error); }
      }
      alert(legacy ? `Imported ${next.length} timer(s)` : `Imported ${next.length} timer(s), ${templates.length} template(s), and settings`);
    } catch (error) {
      if (previous && currentUser?.id === owner) {
        timers = previous.timers;
        templates = previous.templates;
        try {
          saveTemplates();
          applyPreferencesToState(previous.preferences, { save: true });
        } catch (restoreError) { console.warn("Could not rewrite previous settings.", restoreError); }
        render();
      }
      alert(`Failed to import: ${error.message}`);
    } finally {
      importInput.value = "";
      importButton.disabled = false;
    }
  });
  document.querySelectorAll('[data-close-dialog="deletedDialog"]').forEach(button => {
    button.addEventListener("click", () => $("#deletedDialog").close());
  });
  function deletedTimerKey() {
    return `hyperTimer_deleted_${currentUser?.id || "device"}`;
  }
  function readDeletedTimers() {
    const cutoff = Date.now() - 30 * 86400000;
    try {
      const saved = JSON.parse(localStorage.getItem(deletedTimerKey()) || "[]");
      return Array.isArray(saved) ? saved.filter(entry => entry?.timer && entry.deletedAt >= cutoff) : [];
    } catch (error) {
      return [];
    }
  }
  function archiveDeletedTimers(deletedTimers) {
    const deletedAt = Date.now();
    const ids = new Set(deletedTimers.map(timer => timer.id));
    localStorage.setItem(deletedTimerKey(), JSON.stringify([
      ...deletedTimers.map(timer => ({ deletedAt, timer })),
      ...readDeletedTimers().filter(entry => !ids.has(entry.timer.id))
    ]));
  }
  function showDeletedTimers() {
    const list = $("#deletedList");
    const entries = readDeletedTimers();
    list.replaceChildren();
    if (!entries.length) list.textContent = "No recently deleted timers.";
    for (const entry of entries) {
      const row = document.createElement("div");
      row.className = "deleted-row";
      const copy = document.createElement("div");
      const name = document.createElement("strong");
      name.textContent = entry.timer.name || "Untitled";
      const date = document.createElement("div");
      date.className = "note";
      date.textContent = `Deleted ${new Date(entry.deletedAt).toLocaleDateString()}`;
      copy.append(name, date);
      const restore = Object.assign(document.createElement("button"), { className: "btn", type: "button", textContent: "Restore" });
      restore.addEventListener("click", async () => {
        restore.disabled = true;
        try {
          const restored = migrateTimer(entry.timer);
          if (timers.some(timer => timer.id === restored.id)) restored.id = uid("t_");
          await updateAndSaveTimers([...timers, restored]);
          localStorage.setItem(deletedTimerKey(), JSON.stringify(readDeletedTimers().filter(item =>
            item.deletedAt !== entry.deletedAt || item.timer.id !== entry.timer.id
          )));
          $("#deletedOpen").hidden = !readDeletedTimers().length;
          showDeletedTimers();
          $("#deletedStatus").textContent = `Restored ${name.textContent}.`;
        } catch (error) {
          restore.disabled = false;
          $("#deletedStatus").textContent = "Could not restore the timer. Check available browser storage.";
        }
      });
      row.append(copy, restore);
      list.append(row);
    }
  }
  $("#deletedOpen").addEventListener("click", () => {
    $("#deletedStatus").textContent = "";
    showDeletedTimers();
    $("#deletedDialog").showModal();
  });
  editor.addEventListener("close", returnToBoard);
  function validFullscreenPlacement(value) {
    return ["default", "above", "below", "overlay"].includes(value) ? value : "";
  }
  function validFullscreenText(value) {
    return ["standard", "large", "extra", "none"].includes(value) ? value : "";
  }
  function previewFullscreenLayout() {
    $("#layoutPreview").dataset.placement = $("#fullscreenPlacement").value || userPreferences.fullscreenPlacement;
    $("#layoutPreview").dataset.text = $("#fullscreenText").value || userPreferences.fullscreenText;
    $("#globalLayoutPreview").dataset.placement = $("#globalFullscreenPlacement").value;
    $("#globalLayoutPreview").dataset.text = $("#globalFullscreenText").value;
  }
  for (const control of [$("#globalFullscreenPlacement"), $("#globalFullscreenText")]) {
    control.addEventListener("change", async () => {
      applyPreferencesToState({ ...userPreferences, fullscreenPlacement: $("#globalFullscreenPlacement").value,
        fullscreenText: $("#globalFullscreenText").value });
      previewFullscreenLayout();
      render();
      try { await pushPreferencesToCloud(); }
      catch (error) { console.warn("Full-screen layout was saved on this device.", error); }
    });
  }
  $("#fullscreenPlacement").addEventListener("change", previewFullscreenLayout);
  $("#fullscreenText").addEventListener("change", previewFullscreenLayout);
  const awakeBoard = $("#awakeBoard");
  const awakeFullscreen = $("#awakeFullscreen");
  const awakeStatus = $("#awakeStatus");
  awakeBoard.checked = localStorage.getItem("hyperTimer_awakeBoard") === "on";
  awakeFullscreen.checked = localStorage.getItem("hyperTimer_awakeFullscreen") === "on";
  let screenLock = null;
  let requestingScreenLock = false;
  let requestedScreenAwake = false;
  function wantsScreenAwake() {
    if (document.hidden) return false;
    if (pairScreen.open) {
      return displayedPair.some(id => {
        const timer = timers.find(item => String(item.id) === id);
        return timer?.awakeFullscreen ? timer.awakeFullscreen === "on" : awakeFullscreen.checked;
      });
    }
    const card = activeNativeFullscreenElement() || fallbackFullscreenCard;
    if (card) {
      const timer = timers.find(item => String(item.id) === card.dataset.id);
      return timer?.awakeFullscreen ? timer.awakeFullscreen === "on" : awakeFullscreen.checked;
    }
    return awakeBoard.checked || timers.some(timer => timer.awakeBoard && !timer.paused && remainingMs(timer) > 0);
  }
  async function updateScreenAwake() {
    if (!navigator.wakeLock) return;
    const wanted = wantsScreenAwake();
    if (wanted === requestedScreenAwake) return;
    requestedScreenAwake = wanted;
    if (!wanted) {
      const previous = screenLock;
      screenLock = null;
      try { await previous?.release(); } catch (error) { console.warn("Screen wake lock release failed", error); }
      awakeStatus.textContent = "Saved on this device.";
      return;
    }
    if (requestingScreenLock || screenLock) return;
    requestingScreenLock = true;
    try {
      const lock = await navigator.wakeLock.request("screen");
      if (!wantsScreenAwake()) {
        await lock.release();
        return;
      }
      screenLock = lock;
      awakeStatus.textContent = "Keeping the screen awake.";
      lock.addEventListener("release", () => {
        if (screenLock === lock) {
          screenLock = null;
          awakeStatus.textContent = "The browser released the screen wake lock.";
        }
      });
    } catch (error) {
      awakeStatus.textContent = "The browser could not keep the screen awake.";
    } finally { requestingScreenLock = false; }
  }
  for (const [control, key] of [[awakeBoard, "hyperTimer_awakeBoard"], [awakeFullscreen, "hyperTimer_awakeFullscreen"]]) {
    control.disabled = !navigator.wakeLock;
    control.addEventListener("change", () => {
      localStorage.setItem(key, control.checked ? "on" : "off");
      updateScreenAwake();
    });
  }
  if (!navigator.wakeLock) awakeStatus.textContent = "Screen wake lock is unavailable in this browser.";
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !screenLock && !requestingScreenLock) requestedScreenAwake = false;
    updateScreenAwake();
  });
  function moveTemplate(id, to) {
    const from = templates.findIndex(template => template.id === id);
    if (from < 0 || to < 0 || to >= templates.length || from === to) return;
    const next = [...templates];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    templates = next;
    saveTemplates();
    openTemplateMenu();
    [...templateMenu.children].find(row => row.dataset.templateId === id)?.querySelector(".template-drag")?.focus();
  }
  function beginTemplateDrag(event, handle, row) {
    if (event.button || !event.isPrimary) return;
    const pointer = event.pointerId;
    handle.setPointerCapture(pointer);
    row.classList.add("dragging");
    let target = null;
    const move = event => {
      target?.classList.remove("drop-target");
      target = document.elementFromPoint(event.clientX, event.clientY)?.closest("[data-template-id]");
      if (target && target !== row) target.classList.add("drop-target");
    };
    const finish = event => {
      row.classList.remove("dragging");
      target?.classList.remove("drop-target");
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", finish);
      handle.removeEventListener("pointercancel", finish);
      if (event.type === "pointerup" && target && target !== row) {
        moveTemplate(row.dataset.templateId, [...templateMenu.children].indexOf(target));
      }
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", finish);
    handle.addEventListener("pointercancel", finish);
  }
  document.querySelectorAll('[data-close-dialog="pairPicker"]').forEach(button => {
    button.addEventListener("click", () => $("#pairPicker").close());
  });
  const pairScreen = $("#pairScreen");
  const pairCards = $("#pairCards");
  const pairStage = $("#pairStage");
  let pairNative = false;
  const pairFirst = $("#pairFirst");
  const pairSecond = $("#pairSecond");
  const pairStart = $("#pairStart");
  let displayedPair = [];
  const pairOpen = $("#pairOpen");
  const pairStorageKey = () => `hyperTimer_split_${currentUser?.id || "local"}`;

  function pairBoardTimers() {
    const byId = new Map(timers.map(timer => [String(timer.id), timer]));
    return [...groupTimerCards(grid).keys()].map(id => byId.get(id));
  }

  function lastSplit(board) {
    try {
      const saved = JSON.parse(localStorage.getItem(pairStorageKey()));
      if (Array.isArray(saved)) return board.map(timer => String(timer.id)).filter(id => saved.includes(id));
    } catch (error) {
      console.warn("Could not read the last split", error);
    }
    return [];
  }

  let pairTheater = false;
  function openPairPicker(event) {
    event.preventDefault();
    if (!canPairFullscreenTimers() || timers.length < 2) return;
    pairTheater = event.type === "contextmenu";
    const board = pairBoardTimers();
    const saved = lastSplit(board);
    const ids = [...saved, ...board.map(timer => String(timer.id)).filter(id => !saved.includes(id))];
    [pairFirst, pairSecond].forEach((select, index) => {
      select.replaceChildren(...board.map(timer => new Option(timer.name || "Untitled", timer.id)));
      select.value = ids[index];
    });
    updatePairStart();
    $("#pairPicker").showModal();
  }

  pairOpen.addEventListener("click", openPairPicker);
  pairOpen.addEventListener("contextmenu", openPairPicker);
  function updatePairStart() {
    pairStart.disabled = !pairFirst.value || !pairSecond.value || pairFirst.value === pairSecond.value;
  }
  pairFirst.addEventListener("change", updatePairStart);
  pairSecond.addEventListener("change", updatePairStart);
  function renderPair() {
    const cards = displayedPair.map(id => {
      const timer = timers.find(item => String(item.id) === id);
      if (timer) return buildTimerCards(timer)[0];
      const empty = document.createElement("p");
      empty.textContent = "This timer was removed.";
      return empty;
    });
    const ringAndBar = cards.length === 2 && cards.some(card => card.dataset.displayStyle === "ring")
      && cards.some(card => card.dataset.displayStyle === "bar");
    pairCards.classList.toggle("pair-ring-and-bar", ringAndBar);
    pairCards.replaceChildren(...cards);
    cards.forEach(scheduleFullscreenRedraw);
  }
  async function openPairScreen(ids, { theater = false } = {}) {
    displayedPair = ids;
    renderPair();
    pairScreen.showModal();
    if (!theater) pairNative = await tryEnterNativeFullscreen(pairStage)
      && activeNativeFullscreenElement() === pairStage;
    [...pairCards.children].forEach(scheduleFullscreenRedraw);
  }

  function startPair(event) {
    event.preventDefault();
    if (pairStart.disabled || !canPairFullscreenTimers()) return;
    const ids = pairBoardTimers().map(timer => String(timer.id))
      .filter(id => id === pairFirst.value || id === pairSecond.value);
    if (ids.length !== 2) return;
    try {
      localStorage.setItem(pairStorageKey(), JSON.stringify(ids));
    } catch (error) {
      console.warn("Could not save the last split", error);
    }
    $("#pairPicker").close();
    openPairScreen(ids, { theater: pairTheater || event.type === "contextmenu" });
  }
  pairStart.addEventListener("click", startPair);
  pairStart.addEventListener("contextmenu", startPair);
  document.addEventListener("fullscreenchange", () => {
    if (pairNative && document.fullscreenElement !== pairStage) {
      pairNative = false;
      if (pairScreen.open) pairScreen.close();
    }
  });
  $("#pairExit").addEventListener("click", async () => {
    if (document.fullscreenElement === pairStage) await exitNativeFullscreenIfActive();
    if (pairScreen.open) pairScreen.close();
  });
  pairScreen.addEventListener("close", () => {
    if (document.fullscreenElement === pairStage) exitNativeFullscreenIfActive();
    pairCards.replaceChildren();
    $("#pairOpen").focus();
  });
  document.querySelectorAll('[data-close-dialog="applyTemplateDialog"]').forEach(button => {
    button.addEventListener("click", () => $("#applyTemplateDialog").close());
  });
  const applyDialog = $("#applyTemplateDialog");
  const templatePicker = $("#templateApplySource");
  let templateAlertSource = null;
  let templateAppearanceSource = null;
  const templateGroups = () => [...applyDialog.querySelectorAll("input:checked")].map(input => input.value);

  $("#timerApplyOpen").addEventListener("click", () => {
    templatePicker.replaceChildren(...templates.map(template => new Option(template.name, template.id)));
    applyDialog.querySelectorAll("input").forEach(input => { input.checked = input.defaultChecked; });
    describeTemplateApply();
    applyDialog.showModal();
  });
  function describeTemplateApply() {
    const template = templates.find(item => item.id === templatePicker.value);
    const isWheel = f.style.value === "wheel";
    const wheelTemplate = template?.style === "wheel";
    $("#legacyTemplateGroups").hidden = !!template?.fields;
    if (template?.fields) {
      const restricted = (template.fields.f_style === "wheel" || template.fields.f_mode === "chance") && !canUseWheel();
      $("#templateApplySave").disabled = restricted || !Object.keys(template.fields).length;
      $("#templateApplySummary").textContent = restricted ? "Sign in to apply this Chance template." :
        "Only fields included in the template will be loaded. Save the timer to apply them.";
      return;
    }
    const alerts = applyDialog.querySelector('[value="alerts"]');
    alerts.disabled = isWheel || wheelTemplate;
    if (alerts.disabled) alerts.checked = false;
    const groups = templateGroups();
    const restricted = wheelTemplate && !canUseWheel();
    const crossWheel = groups.includes("appearance") && isWheel !== wheelTemplate;
    $("#templateApplySave").disabled = !template || !groups.length || restricted || crossWheel;
    $("#templateApplySummary").textContent = restricted ? "Your account does not have access to this animation."
      : crossWheel ? (wheelTemplate ? "Use this Wheel template from the template library to create a Wheel timer."
        : "Choose a Wheel template to apply appearance settings to this timer.")
      : isWheel && wheelTemplate ? "The Gmail label, forecast, cutoff, and spin schedule stay as set in the editor."
      : "Timing fields stay as set in the editor. Save the timer to apply these changes.";
  }
  applyDialog.addEventListener("change", describeTemplateApply);
  $("#templateApplySave").addEventListener("click", async () => {
    const template = templates.find(item => item.id === templatePicker.value);
    if (!template || $("#templateApplySave").disabled) return;
    if (template.fields) {
      loadOptionalTemplateFields(template);
      if (f.style.value === "wheel" && canUseWheel()) {
        await wheelPreparation;
        if (editor.open && f.style.value === "wheel") loadOptionalTemplateFields(template, { wheelOnly: true });
      }
      $("#timerTemplateStaged").textContent = `Loaded settings from ${template.name}. Save to apply them.`;
      $("#timerTemplateStaged").hidden = false;
      applyDialog.close();
      return;
    }
    const groups = templateGroups();
    if (groups.includes("appearance")) {
      templateAppearanceSource = template;
      f.style.value = template.style || "bar";
      f.color.value = template.color || "#6c7bff";
      f.color2.value = template.color2 || f.color.value;
      loadTimerFormat(template);
      timerStackEditor.load(template.stack, template);
      f.ring_thickness.value = template.ring_thickness ?? 10;
      f.ease.value = template.ease || "linear";
      f.tick.value = template.tick ?? 100;
      f.ms.value = template.ms || "off";
      f.lettersSubanimation.value = normalizeSubanimation(template.lettersSubanimation);
      for (const key of ["mb_bars", "mb_ticks", "letters_n"]) f[key].value = template[key] ?? "";
      lettersSubanimationEditor.load(template.lettersSubanimationSettings, {
        color: f.color.value, color2: f.color2.value, ring_thickness: Math.min(5, +f.ring_thickness.value),
        mb_bars: template.mb_bars, mb_ticks: template.mb_ticks
      });
      if (template.style === "wheel") {
        wheelEditor?.loadAppearance(template.wheel);
        loadWheelCountdown(template.wheel);
      }
      f.style.dispatchEvent(new Event("change"));
      f.units.dispatchEvent(new Event("change"));
    }
    if (groups.includes("alerts")) {
      templateAlertSource = template;
      renderTrList(template.triggers || []);
      f.doneSound.value = "";
      f.doneTts.value = template.doneTts || "";
    }
    if (groups.includes("fullscreen")) {
      const custom = Array.isArray(template.fullscreenControls);
      hasTimerFullscreenOverride = custom;
      fillFullscreenControls($("#timerFullscreenControls"), effectiveFullscreenControls(template));
    }
    $("#timerTemplateStaged").textContent = `Loaded settings from ${template.name}. Save to apply them.`;
    $("#timerTemplateStaged").hidden = false;
    applyDialog.close();
  });
  let checkedSmartDeadline = null;
  let smartCheckGeneration = 0;
  const smartDeadlineRefresh = $("#smartDeadlineRefresh");
  const smartDeadlineResult = $("#smartDeadlineResult");
  function clearSmartDeadlineCheck() {
    smartCheckGeneration++;
    checkedSmartDeadline = null;
    smartDeadlineRefresh.disabled = false;
    smartDeadlineResult.textContent = "Check the current deadline for this market URL.";
  }
  f.smartUrl.addEventListener("input", clearSmartDeadlineCheck);
  editor.addEventListener("close", clearSmartDeadlineCheck);
  smartDeadlineRefresh.addEventListener("click", async () => {
    const url = f.smartUrl.value.trim();
    if (!url || !f.smartUrl.checkValidity()) {
      smartDeadlineResult.textContent = "Enter a valid market URL first.";
      return;
    }
    const generation = ++smartCheckGeneration;
    checkedSmartDeadline = null;
    smartDeadlineRefresh.disabled = true;
    smartDeadlineResult.textContent = "Checking market…";
    const target = await getExpectedDate(url);
    if (generation !== smartCheckGeneration) return;
    smartDeadlineRefresh.disabled = false;
    if (!target) {
      smartDeadlineResult.textContent = "Could not check the market deadline. Try again.";
      return;
    }
    checkedSmartDeadline = { url, target };
    const current = timers.find(timer => timer.id === editId && timer.smartUrl === url);
    const stamp = new Date(target).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
    smartDeadlineResult.textContent = current?.targetMs === target ? `Deadline unchanged · ${stamp}`
      : `Market deadline · ${stamp}. Save the timer to use it.`;
  });
  registerServiceWorker();
  updateUIForLoginState();
  load();
  render(); 
  requestAnimationFrame(tick);
})();
