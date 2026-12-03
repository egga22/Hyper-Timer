import { z } from 'zod';

const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const integer = (min, max) => z.number().int().min(min).max(max);
const style = z.enum(['none', 'bar', 'ring', 'pie', 'multibar', 'letters', 'color', 'pro']);
const sound = z.string().max(200_000).regex(/^data:audio\/[\w.+-]+;base64,[A-Za-z0-9+/=]+$/).nullable();
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const visuals = {
  color: hex.optional(), color2: hex.optional(),
  ring_thickness: integer(4, 40).optional(),
  ease: z.enum(['linear', 'easeOut', 'easeInOut']).optional(),
  mb_bars: integer(2, 5).nullable().optional(), mb_ticks: integer(8, 40).nullable().optional(),
  letters_n: integer(1, 7).nullable().optional(), lettersSubanimation: style.optional()
};

function animation(depth, compact = false) {
  return z.strictObject({
    ...visuals, style: style.optional(),
    ...(depth && {
      lettersSubanimationSettings: animation(depth - 1, compact).nullable().optional(),
      stack: z.strictObject({
        layout: z.enum(['vertical', 'horizontal', 'grid', 'legacy']),
        columns: integer(1, 12).optional(), gap: integer(0, 40).optional(),
        items: z.array(z.strictObject({ style, settings: animation(depth - 1, compact).nullable().optional() })).min(1).max(12)
      }).nullable().optional()
    }),
    ...(!depth && compact && {
      stack: z.json().optional().describe('Nested Stack settings use the same layout, columns, gap, and items shape.'),
      lettersSubanimationSettings: z.json().optional().describe('Nested animation settings use the same appearance fields.')
    })
  });
}

const editorFields = {
  splitStyles: z.array(z.enum(['multibar', 'letters', 'color'])).max(3).optional(),
  units: z.string().min(1).max(40).optional(), format: z.string().max(1000).optional(),
  percentDigits: integer(0, 10).optional(), tick: integer(16, 60_000).optional(),
  ms: z.enum(['on', 'off']).optional(), pinned: z.boolean().optional(),
  awakeFullscreen: z.enum(['', 'on', 'off']).optional(), awakeBoard: z.boolean().optional(),
  fullscreenPlacement: z.enum(['', 'default', 'overlay', 'above', 'below']).optional(),
  fullscreenText: z.enum(['', 'standard', 'large', 'extra', 'none']).optional(),
  fullscreenControls: z.array(z.enum(['pause', 'duplicate', 'prestige', 'tplsave', 'edit', 'delete'])).max(6).nullable().optional(),
  doneTts: z.string().max(1000).optional(), doneSoundDataUrl: sound.optional(),
  triggers: z.array(z.strictObject({
    id: z.string().min(1).max(100).optional(),
    type: z.enum(['percent', 'time', 'interval']),
    valuePercent: z.number().min(0).max(100).nullable().optional(),
    valueTime: integer(0, 31536000).nullable().optional(),
    valueTimeStr: z.string().max(30).nullable().optional(),
    intervalSec: integer(1, 31536000).nullable().optional(),
    action: z.enum(['sound', 'tts']), ttsTemplate: z.string().max(1000).optional(),
    soundDataUrl: sound.optional(), align: z.literal('elapsed').optional()
  })).max(100).optional(),
  loopConfig: z.strictObject({
    enabled: z.boolean(), interval: integer(1, 10000).optional(),
    unit: z.enum(['day', 'week', 'month', 'year', 'shortterm']).optional(),
    events: z.array(z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('single'), id: z.string().max(100).optional(),
        label: z.string().max(120), timestamp: integer(1, 253402300799999) }),
      z.strictObject({ type: z.literal('weekly'), id: z.string().max(100).optional(),
        label: z.string().max(120), weekdays: z.array(integer(0, 6)).min(1).max(7),
        hour: integer(0, 23), minute: integer(0, 59), intervalWeeks: integer(1, 520).optional(),
        anchorWeekStart: integer(1, 253402300799999).optional() })
    ])).max(100).optional(),
    weeklyDays: z.array(integer(0, 6)).max(7).optional(), weekStartOffset: integer(0, 10000).optional(),
    monthlyMode: z.enum(['day', 'weekday']).optional(), monthlyDay: integer(1, 31).optional(),
    monthlyOrdinal: z.enum(['first', 'second', 'third', 'fourth', 'last']).optional(),
    monthlyWeekday: integer(0, 6).optional(), alignStartToEnd: z.boolean().optional(),
    startBehavior: z.enum(['restart', 'previousEnd', 'sameDuration', 'custom']).optional(),
    startDayOffset: z.union([z.literal(0), z.literal(-1)]).optional(),
    startTime: clock.optional(), startWeekdays: z.array(z.union([clock, z.literal('')])).max(7).optional()
  }).nullable().optional()
};

export const timerAppearance = animation(1, true).extend(editorFields);
const validatedAppearance = animation(5).extend(editorFields);

export function applyEditorSettings(timer, settings) {
  if (!settings) return timer;
  settings = validatedAppearance.parse(settings);
  if (timer.style === 'wheel' && (settings.style || settings.loopConfig?.enabled ||
      settings.triggers?.length || settings.doneSoundDataUrl || settings.doneTts)) {
    throw new Error('Wheel timers use their own animation and confirmation settings.');
  }
  if (timer.mode === 'smart' && settings.loopConfig?.enabled) throw new Error('Smart timers cannot loop.');
  const { triggers, ...fields } = settings;
  if (fields.loopConfig?.enabled && fields.loopConfig.unit === 'shortterm') {
    if (timer.mode !== 'datetime' || !fields.loopConfig.events?.length) {
      throw new Error('Short-term loops require a deadline timer and at least one event.');
    }
    fields.loopConfig = { ...fields.loopConfig,
      events: fields.loopConfig.events.map((event, index) => ({ ...event, id: event.id ?? 'mcp_event_' + (index + 1) })) };
  }
  if (triggers) {
    fields.triggers = triggers.map((trigger, index) => {
      const threshold = { percent: 'valuePercent', time: 'valueTime', interval: 'intervalSec' }[trigger.type];
      if (trigger[threshold] == null) throw new Error('Each trigger requires its matching threshold.');
      const seconds = trigger.valueTime;
      const valueTimeStr = seconds == null ? null : Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
      return { ...trigger, valueTimeStr, id: trigger.id ?? 'mcp_trigger_' + (index + 1), align: 'elapsed' };
    });
    if (new Set(fields.triggers.map(trigger => trigger.id)).size !== triggers.length) {
      throw new Error('Trigger IDs must be unique.');
    }
  }
  const edited = { ...timer, ...fields };
  delete edited.mb_plan;
  delete edited.splitSettings;
  return edited;
}

// Partial templates store selected editor control values in their original form.
const valueFields = [
  'f_mode', 'f_style', 'f_days', 'f_hours', 'f_minutes',
  'f_seconds', 'f_when', 'f_smartMethod', 'f_smartUrl', 'f_startWhen',
  'f_startPct', 'wheelTriggerType', 'wheelLabel', 'wheelGmailModel', 'wheelGmailCriteria',
  'wheelRssUrl', 'wheelRssTitle', 'wheelRssSources', 'wheelRssRequired', 'wheelRssExcluded',
  'wheelRssMode', 'wheelRssScope', 'wheelRssModel', 'wheelRssPrompt', 'wheelCutoff',
  'wheelForecast', 'f_color', 'f_color2', 'f_units', 'percentDigits',
  'f_format', 'f_mb_bars', 'f_mb_ticks', 'f_ring_thickness', 'f_ease',
  'f_tick', 'f_letters_n', 'f_ms', 'wheelInterval', 'wheelSchedule',
  'wheelDuration', 'wheelDurationMode', 'wheelMinDegrees', 'wheelMaxDegrees', 'wheelCountdown',
  'wheelOddsTransition', 'wheelGreen', 'wheelRed', 'wheelYellow', 'wheelMinimum',
  'wheelMinimumGreen', 'wheelMinimumRed', 'wheelMinimumYellow', 'f_lettersSubanimation', 'f_doneTts',
  'f_loopInterval', 'f_loopUnit', 'f_loopWeekStartOffset', 'f_loopMonthlyMode', 'f_loopMonthlyDay',
  'f_loopMonthlyOrdinal', 'f_loopMonthlyWeekday', 'f_loopStartBehavior', 'f_loopStartDay', 'f_loopStartTime',
  'f_loopStartDay0', 'f_loopStartDay1', 'f_loopStartDay2', 'f_loopStartDay3', 'f_loopStartDay4',
  'f_loopStartDay5', 'f_loopStartDay6', 'timerAwakeFullscreen', 'fullscreenPlacement', 'fullscreenText',
];
const toggleFields = [
  'wheelGmailDecision', 'wheelRssWhole', 'wheelRssDated', 'wheelRssAi', 'f_loopEnabled',
  'timerAwakeBoard',
];

export const partialTemplateFields = z.strictObject({
  ...Object.fromEntries(valueFields.map(key => [key, z.string().max(200_000).optional()])),
  ...Object.fromEntries(toggleFields.map(key => [key, z.boolean().optional()])),
  stack: timerAppearance.shape.stack,
  lettersSubanimationSettings: timerAppearance.shape.lettersSubanimationSettings,
  countdownSettings: animation(1, true).nullable().optional(),
  fullscreenControls: timerAppearance.shape.fullscreenControls,
  doneSoundDataUrl: timerAppearance.shape.doneSoundDataUrl,
  triggers: timerAppearance.shape.triggers,
  shortTermEvents: timerAppearance.shape.loopConfig.unwrap().unwrap().shape.events,
  weeklyDays: z.array(z.enum(['0', '1', '2', '3', '4', '5', '6'])).max(7).optional()
});


export function normalizePartialTemplate(fields) {
  const { stack, lettersSubanimationSettings, countdownSettings, triggers } = fields;
  const appearance = applyEditorSettings({}, { stack, lettersSubanimationSettings, triggers });
  return { ...fields, stack: appearance.stack, lettersSubanimationSettings: appearance.lettersSubanimationSettings,
    countdownSettings: countdownSettings == null ? countdownSettings : animation(5).parse(countdownSettings),
    triggers: appearance.triggers };
}


export function partialTimerInputs(fields, args) {
  const settings = {};
  const numbers = new Set(['ring_thickness', 'mb_bars', 'mb_ticks', 'letters_n', 'tick', 'percentDigits']);
  for (const key of Object.keys(timerAppearance.shape)) {
    const field = key === 'awakeFullscreen' ? 'timerAwakeFullscreen' : key === 'awakeBoard' ? 'timerAwakeBoard'
      : ['percentDigits', 'fullscreenPlacement', 'fullscreenText'].includes(key) ? key : 'f_' + key;
    if (fields[field] !== undefined && fields[field] !== '') {
      settings[key] = numbers.has(key) ? Number(fields[field]) : fields[field];
    }
  }
  for (const key of ['stack', 'lettersSubanimationSettings', 'fullscreenControls', 'triggers', 'doneSoundDataUrl']) {
    if (Object.hasOwn(fields, key)) settings[key] = fields[key];
  }
  if (Object.hasOwn(fields, 'f_loopEnabled')) {
    settings.loopConfig = { enabled: fields.f_loopEnabled,
      interval: fields.f_loopInterval ? Number(fields.f_loopInterval) : undefined,
      unit: fields.f_loopUnit || undefined, weeklyDays: fields.weeklyDays?.map(Number),
      weekStartOffset: fields.f_loopWeekStartOffset ? Number(fields.f_loopWeekStartOffset) : undefined,
      monthlyMode: fields.f_loopMonthlyMode || undefined,
      monthlyDay: fields.f_loopMonthlyDay ? Number(fields.f_loopMonthlyDay) : undefined,
      monthlyOrdinal: fields.f_loopMonthlyOrdinal || undefined,
      monthlyWeekday: fields.f_loopMonthlyWeekday ? Number(fields.f_loopMonthlyWeekday) : undefined,
      startBehavior: fields.f_loopStartBehavior || undefined, startTime: fields.f_loopStartTime || undefined,
      startDayOffset: fields.f_loopStartDay ? Number(fields.f_loopStartDay) : undefined,
      startWeekdays: Array.from({ length: 7 }, (_, day) => fields['f_loopStartDay' + day] || ''),
      events: fields.shortTermEvents };
  }
  function iso(local) {
    if (args.templateOffsetMinutes === undefined) {
      throw new Error('Provide templateOffsetMinutes for this template’s saved local dates, or supply explicit timing.');
    }
    const time = Date.parse(local + 'Z') - args.templateOffsetMinutes * 60_000;
    if (!Number.isFinite(time)) throw new Error('This template contains an invalid local date.');
    return new Date(time).toISOString();
  }
  const input = {};
  const mode = args.mode || fields.f_mode || (fields.f_style === 'wheel' ? 'chance' : undefined);
  if (!args.chance && !args.smart && !args.target && args.durationSeconds === undefined) {
    const duration = (Number(fields.f_days || 0) * 86400) + (Number(fields.f_hours || 0) * 3600) +
      (Number(fields.f_minutes || 0) * 60) + Number(fields.f_seconds || 0);
    if ((!mode || mode === 'duration') && duration > 0) input.durationSeconds = duration;
    if ((!mode || mode === 'datetime') && fields.f_when) input.target = iso(fields.f_when);
    if ((!mode || mode === 'smart') && fields.f_smartUrl) input.smart = { marketUrl: fields.f_smartUrl };
    if (mode === 'chance' && fields.wheelCutoff && fields.wheelInterval) {
      const lines = value => (value ?? '').split('\n').map(line => line.trim()).filter(Boolean);
      const ai = fields.wheelRssAi ? { model: fields.wheelRssModel || 'gpt-4.1-mini', prompt: fields.wheelRssPrompt } : undefined;
      const hasRules = fields.wheelRssRequired || fields.wheelRssExcluded || fields.wheelRssWhole ||
        fields.wheelRssDated || fields.wheelRssScope === 'text' || fields.wheelRssMode === 'any';
      const rss = { source: 'rss', url: fields.wheelRssUrl, title: fields.wheelRssTitle, ai,
        sources: lines(fields.wheelRssSources), rules: hasRules ? { required: lines(fields.wheelRssRequired),
          excluded: lines(fields.wheelRssExcluded), mode: fields.wheelRssMode || 'all',
          scope: fields.wheelRssScope || 'title', whole: !!fields.wheelRssWhole, dated: !!fields.wheelRssDated } : undefined };
      const gmail = { source: 'gmail', label: fields.wheelLabel,
        decision: fields.wheelGmailDecision ? { model: fields.wheelGmailModel || 'gpt-4.1-mini', prompt: fields.wheelGmailCriteria } : undefined };
      const minimum = Number(fields.wheelMinimum || 5);
      input.chance = {
        cutoff: iso(fields.wheelCutoff), intervalSeconds: Number(fields.wheelInterval),
        offsetMinutes: args.templateOffsetMinutes, schedule: fields.wheelSchedule,
        forecast: fields.wheelForecast ? JSON.parse(fields.wheelForecast) : undefined,
        minimumWedges: { green: Number(fields.wheelMinimumGreen || minimum) / 100,
          red: Number(fields.wheelMinimumRed || minimum) / 100, yellow: Number(fields.wheelMinimumYellow || 5) / 100 },
        colors: { green: fields.wheelGreen || '#53cc79', red: fields.wheelRed || '#bd414b',
          yellow: fields.wheelYellow || '#ffcd43' },
        animation: { durationMs: Math.round(Number(fields.wheelDuration || 1) * 1000),
          mode: fields.wheelDurationMode || 'per-wheel', minDegrees: Number(fields.wheelMinDegrees || 360),
          maxDegrees: Number(fields.wheelMaxDegrees || 1080) },
        countdown: fields.wheelCountdown, countdownSettings: fields.countdownSettings || undefined,
        oddsTransition: fields.wheelOddsTransition || undefined,
        confirmation: fields.wheelTriggerType === 'gmail' ? gmail : rss
      };
    }
  }
  if (!args.start && !args.chance && !input.chance && args.durationSeconds === undefined && input.durationSeconds === undefined) {
    if (fields.f_startWhen) input.start = { at: iso(fields.f_startWhen) };
    else if (fields.f_startPct) input.start = { percentElapsed: Number(fields.f_startPct) };
  }
  if (settings.style === 'wheel') delete settings.style;
  return { ...input, ...args, settings: { ...settings, ...args.settings } };
}
