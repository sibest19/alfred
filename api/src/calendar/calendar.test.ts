// Event alerts (VALARM): writing, replacing and removing them, keeping them on other changes, and listing them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import ICAL from 'ical.js';
import type { DAVCalendar } from 'tsdav';
import { apply, changeSeries, exceptionFor, fields, line, newEvent, occurrenceOn, occurrences, parse, view } from './calendar.js';
import { fromWall } from '../clock.js';
import { HttpError } from '../http.js';

const calendar = { url: 'https://dav.example/calendars/home/', displayName: 'Home' } as DAVCalendar;

const create = (body: Record<string, unknown>) => newEvent(fields({ title: 'Dentist', start: '2026-11-13 18:00', ...body }, true)).ics;

/** The ICS after a PATCH-like change of a plain event. */
function update(ics: string, body: Record<string, unknown>) {
  const parsed = parse(ics)!;
  apply(parsed.event, fields(body, false));
  return parsed.root.toString();
}

const alarms = (ics: string, which = parse(ics)!.master) => which.getAllSubcomponents('valarm').map((a) => ({
  action: a.getFirstPropertyValue('action'),
  trigger: a.getFirstProperty('trigger')!.toICALString(),
  description: a.getFirstPropertyValue('description'),
}));

const listed = (ics: string) => {
  const { event } = parse(ics)!;
  return view('3fa2b9c1', calendar, event, { start: event.startDate, end: event.endDate, item: event });
};

test('a new event with alerts has one display alarm per alert, before its start, with its title', () => {
  assert.deepEqual(alarms(create({ alerts: '15,1440' })), [
    { action: 'DISPLAY', trigger: 'TRIGGER:-PT15M', description: 'Dentist' },
    { action: 'DISPLAY', trigger: 'TRIGGER:-P1D', description: 'Dentist' },
  ]);
  assert.deepEqual(alarms(create({ alerts: '0' })).map((a) => a.trigger), ['TRIGGER:PT0S']);
  // duplicates collapse, the order is by time
  assert.deepEqual(alarms(create({ alerts: '60, 15,60' })).map((a) => a.trigger), ['TRIGGER:-PT15M', 'TRIGGER:-PT1H']);
});

test('a new event without alerts has no alarm', () => {
  assert.deepEqual(alarms(create({})), []);
  assert.deepEqual(alarms(create({ alerts: '' })), []);
});

test('an all-day event\'s alerts count from the start of its day', () => {
  const ics = create({ start: '2026-11-13', alerts: '900' });
  assert.ok(ics.includes('DTSTART;VALUE=DATE:20261113'));
  assert.deepEqual(alarms(ics).map((a) => a.trigger), ['TRIGGER:-PT15H']);
});

test('alerts replace every alarm of the event; "-" removes them; a change without alerts keeps them', () => {
  const ics = create({ alerts: '15,1440' });
  assert.deepEqual(alarms(update(ics, { alerts: '30' })).map((a) => a.trigger), ['TRIGGER:-PT30M']);
  assert.deepEqual(alarms(update(ics, { alerts: '-' })), []);
  const moved = update(ics, { start: '2026-11-14 09:00', location: 'Clinic', notes: 'bring the card' });
  assert.deepEqual(alarms(moved), alarms(ics));
});

test('a phone\'s own alarms survive changes without alerts and go when alerts are given', () => {
  const ics = create({}).replace('END:VEVENT', 'BEGIN:VALARM\r\nACTION:AUDIO\r\nTRIGGER:-PT5M\r\nEND:VALARM\r\nEND:VEVENT');
  assert.equal(alarms(update(ics, { notes: 'x' })).length, 1);
  assert.deepEqual(alarms(update(ics, { alerts: '10' })), [{ action: 'DISPLAY', trigger: 'TRIGGER:-PT10M', description: 'Dentist' }]);
});

test('a new title renames the display alarms', () => {
  const ics = update(create({ alerts: '15,1440' }), { title: 'Dentist, check-up' });
  assert.deepEqual(alarms(ics).map((a) => a.description), ['Dentist, check-up', 'Dentist, check-up']);
});

test('a changed occurrence of a series keeps the series\' alarms, or takes its own alerts', () => {
  const series = create({ alerts: '15' }).replace('END:VEVENT', 'RRULE:FREQ=WEEKLY\r\nEND:VEVENT');
  const changeOne = (body: Record<string, unknown>) => {
    const parsed = parse(series)!;
    const o = occurrenceOn(parsed.event, '2026-11-20', 'change');
    const v = exceptionFor(parsed, o);
    apply(new ICAL.Event(v), fields(body, false));
    return { ics: parsed.root.toString(), v };
  };
  const kept = changeOne({ start: '2026-11-20 19:00' });
  assert.deepEqual(alarms(kept.ics, kept.v), alarms(series));
  assert.deepEqual(alarms(kept.ics), alarms(series));
  const own = changeOne({ alerts: '60' });
  assert.deepEqual(alarms(own.ics, own.v).map((a) => a.trigger), ['TRIGGER:-PT1H']);
  assert.deepEqual(alarms(own.ics).map((a) => a.trigger), ['TRIGGER:-PT15M'], 'the series keeps its own');

  // series=true: the master's alarms change, and those of the occurrences changed before
  const parsed = parse(own.ics)!;
  changeSeries(parsed, occurrenceOn(parsed.event, '2026-11-27', 'change'), fields({ alerts: '30,60' }, false));
  const after = parsed.root.toString();
  const [master, override] = parse(after)!.root.getAllSubcomponents('vevent');
  assert.ok(override.hasProperty('recurrence-id'));
  for (const v of [master, override]) assert.deepEqual(alarms(after, v).map((a) => a.trigger), ['TRIGGER:-PT30M', 'TRIGGER:-PT1H']);
});

test('a changed occurrence copies the series\' relative alarms only, without the phone\'s "rang" mark', () => {
  const series = create({ alerts: '15' }).replace('END:VEVENT', 'RRULE:FREQ=WEEKLY\r\n'
    + 'BEGIN:VALARM\r\nACTION:AUDIO\r\nTRIGGER;VALUE=DATE-TIME:20261120T165500Z\r\nEND:VALARM\r\nEND:VEVENT')
    .replace('TRIGGER:-PT15M', 'TRIGGER:-PT15M\r\nACKNOWLEDGED:20261113T165000Z');
  const parsed = parse(series)!;
  const v = exceptionFor(parsed, occurrenceOn(parsed.event, '2026-11-20', 'change'));
  const copied = v.getAllSubcomponents('valarm');
  assert.equal(copied.length, 1);
  assert.equal(copied[0].getFirstProperty('trigger')!.toICALString(), 'TRIGGER:-PT15M');
  assert.equal(copied[0].getFirstPropertyValue('acknowledged'), null);
  assert.equal(parsed.master.getAllSubcomponents('valarm').length, 2, 'the series keeps its own');
});

test('a listed series shows each occurrence\'s own alerts', () => {
  const parsed = parse(create({ alerts: '15' }).replace('END:VEVENT', 'RRULE:FREQ=WEEKLY\r\nEND:VEVENT'))!;
  apply(new ICAL.Event(exceptionFor(parsed, occurrenceOn(parsed.event, '2026-11-20', 'change'))), fields({ alerts: '60' }, false));
  const { event } = parse(parsed.root.toString())!;
  const shown = occurrences(event, fromWall(2026, 11, 13), fromWall(2026, 11, 28)).map((o) => line(view('3fa2b9c1', calendar, event, o)));
  assert.equal(shown.length, 3);
  assert.ok(shown[0].startsWith('[3fa2b9c1] Fri 2026-11-13 18:00') && shown[0].includes('| alerts 15m'), shown[0]);
  assert.ok(shown[1].startsWith('[3fa2b9c1] Fri 2026-11-20 18:00') && shown[1].includes('| alerts 1h'), shown[1]);
  assert.ok(shown[2].startsWith('[3fa2b9c1] Fri 2026-11-27 18:00') && shown[2].includes('| alerts 15m'), shown[2]);
});

test('a direct caller may send alerts as a JSON array', () => {
  assert.deepEqual(fields({ alerts: [1440, 15, 15] }, false).alerts, [15, 1440]);
  assert.deepEqual(fields({ alerts: [] }, false).alerts, []);
  for (const alerts of [[-1], [1.5], [5, 10, 15, 20], ['soon']]) {
    assert.throws(() => fields({ alerts }, false), (err: unknown) => err instanceof HttpError && err.status === 400, JSON.stringify(alerts));
  }
});

test('invalid alerts are refused with what to fix', () => {
  for (const alerts of ['soon', '-15', '15,-1', '1.5', '5,10,15,20', '40321', '15,,30', '15m']) {
    assert.throws(() => fields({ title: 'x', start: '2026-11-13 18:00', alerts }, true),
      (err: unknown) => err instanceof HttpError && err.status === 400 && /alerts: up to 3 whole minutes/.test(err.message), alerts);
  }
  assert.doesNotThrow(() => fields({ alerts: '40320,0' }, false));
});

test('the listing shows the alerts in short units', () => {
  const e = listed(create({ alerts: '1440,15,0' }));
  assert.deepEqual(e.alerts, [0, 15, 1440]);
  assert.ok(line(e).includes('| alerts at start, 15m, 1d'), line(e));
  // a phone's alarms: any action, one after the start; those from the end or at a fixed time are not counted
  const phone = create({}).replace('END:VEVENT', ['TRIGGER:-PT90M', 'TRIGGER:-PT2H', 'TRIGGER:PT10M', 'TRIGGER;RELATED=END:-PT5M', 'TRIGGER;RELATED=end:-PT7M', 'TRIGGER;VALUE=DATE-TIME:20261113T120000Z']
    .map((t) => `BEGIN:VALARM\r\nACTION:AUDIO\r\n${t}\r\nEND:VALARM\r\n`).join('') + 'END:VEVENT');
  assert.ok(line(listed(phone)).includes('| alerts 10m after, 90m, 2h'), line(listed(phone)));
  const none = listed(create({}));
  assert.deepEqual(none.alerts, []);
  assert.ok(!line(none).includes('alerts'));
});
