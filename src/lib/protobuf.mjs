// Koder GTFS Realtime (protobuf, proto2) bez zależności w czasie działania.
//
// Wejście to obiekt w postaci pól z `proto/gtfs-realtime.proto`: nazwy snake_case, wartości
// wyliczeń nazwami (`'FULL_DATASET'`), napisy wielojęzyczne jako `TranslatedString`
// (`{translation: [{text, language}]}`). Tę samą postać wydajemy jako JSON (`?format=json`,
// 11.6), więc podgląd i kontrakt nie mogą się rozjechać.
//
// Koder jest sterowany opisem wiadomości przepisanym z oficjalnego pliku `.proto` i jest
// **ścisły**: nieznane pole, napis podany jako obiekt, nieznana wartość wyliczenia albo brak
// pola wymaganego to wyjątek. Pierwsza implementacja przyjmowała cokolwiek i wysyłała
// „[object Object]” w `alerts.pb` — tu taki błąd kończy się wyjątkiem w teście, nie w kanale.
// Test dekoduje każdy kanał niezależnym dekoderem (protobufjs) z oficjalnego `.proto`.

const WIRE = { VARINT: 0, I64: 1, LEN: 2, I32: 5 };

export const ENUMS = {
  Incrementality: { FULL_DATASET: 0, DIFFERENTIAL: 1 },
  TripScheduleRelationship: { SCHEDULED: 0, ADDED: 1, UNSCHEDULED: 2, CANCELED: 3, REPLACEMENT: 5, DUPLICATED: 6, DELETED: 7, NEW: 8 },
  StopScheduleRelationship: { SCHEDULED: 0, SKIPPED: 1, NO_DATA: 2, UNSCHEDULED: 3 },
  VehicleStopStatus: { INCOMING_AT: 0, STOPPED_AT: 1, IN_TRANSIT_TO: 2 },
  CongestionLevel: { UNKNOWN_CONGESTION_LEVEL: 0, RUNNING_SMOOTHLY: 1, STOP_AND_GO: 2, CONGESTION: 3, SEVERE_CONGESTION: 4 },
  OccupancyStatus: {
    EMPTY: 0, MANY_SEATS_AVAILABLE: 1, FEW_SEATS_AVAILABLE: 2, STANDING_ROOM_ONLY: 3, CRUSHED_STANDING_ROOM_ONLY: 4,
    FULL: 5, NOT_ACCEPTING_PASSENGERS: 6, NO_DATA_AVAILABLE: 7, NOT_BOARDABLE: 8,
  },
  WheelchairAccessible: { NO_VALUE: 0, UNKNOWN: 1, WHEELCHAIR_ACCESSIBLE: 2, WHEELCHAIR_INACCESSIBLE: 3 },
  Cause: {
    UNKNOWN_CAUSE: 1, OTHER_CAUSE: 2, TECHNICAL_PROBLEM: 3, STRIKE: 4, DEMONSTRATION: 5, ACCIDENT: 6, HOLIDAY: 7,
    WEATHER: 8, MAINTENANCE: 9, CONSTRUCTION: 10, POLICE_ACTIVITY: 11, MEDICAL_EMERGENCY: 12, SPECIAL_EVENT: 13,
  },
  Effect: {
    NO_SERVICE: 1, REDUCED_SERVICE: 2, SIGNIFICANT_DELAYS: 3, DETOUR: 4, ADDITIONAL_SERVICE: 5, MODIFIED_SERVICE: 6,
    OTHER_EFFECT: 7, UNKNOWN_EFFECT: 8, STOP_MOVED: 9, NO_EFFECT: 10, ACCESSIBILITY_ISSUE: 11,
  },
  SeverityLevel: { UNKNOWN_SEVERITY: 1, INFO: 2, WARNING: 3, SEVERE: 4 },
};

// [nazwa, numer, typ, cel (wiadomość albo wyliczenie), krotność]
// Kolejność pól = kolejność deklaracji w `.proto` (tak wypisuje je też JSON).
const R = 'repeated';
const REQ = 'required';
export const MESSAGES = {
  FeedMessage: [['header', 1, 'message', 'FeedHeader', REQ], ['entity', 2, 'message', 'FeedEntity', R]],
  FeedHeader: [
    ['gtfs_realtime_version', 1, 'string', null, REQ], ['incrementality', 2, 'enum', 'Incrementality'],
    ['timestamp', 3, 'uint64'], ['feed_version', 4, 'string'],
  ],
  FeedEntity: [
    ['id', 1, 'string', null, REQ], ['is_deleted', 2, 'bool'], ['trip_update', 3, 'message', 'TripUpdate'],
    ['vehicle', 4, 'message', 'VehiclePosition'], ['alert', 5, 'message', 'Alert'],
  ],
  TripUpdate: [
    ['trip', 1, 'message', 'TripDescriptor', REQ], ['vehicle', 3, 'message', 'VehicleDescriptor'],
    ['stop_time_update', 2, 'message', 'StopTimeUpdate', R], ['timestamp', 4, 'uint64'], ['delay', 5, 'int32'],
  ],
  StopTimeEvent: [['delay', 1, 'int32'], ['time', 2, 'int64'], ['uncertainty', 3, 'int32'], ['scheduled_time', 4, 'int64']],
  StopTimeUpdate: [
    ['stop_sequence', 1, 'uint32'], ['stop_id', 4, 'string'], ['arrival', 2, 'message', 'StopTimeEvent'],
    ['departure', 3, 'message', 'StopTimeEvent'], ['departure_occupancy_status', 7, 'enum', 'OccupancyStatus'],
    ['schedule_relationship', 5, 'enum', 'StopScheduleRelationship'],
  ],
  VehiclePosition: [
    ['trip', 1, 'message', 'TripDescriptor'], ['vehicle', 8, 'message', 'VehicleDescriptor'],
    ['position', 2, 'message', 'Position'], ['current_stop_sequence', 3, 'uint32'], ['stop_id', 7, 'string'],
    ['current_status', 4, 'enum', 'VehicleStopStatus'], ['timestamp', 5, 'uint64'],
    ['congestion_level', 6, 'enum', 'CongestionLevel'], ['occupancy_status', 9, 'enum', 'OccupancyStatus'],
    ['occupancy_percentage', 10, 'uint32'],
  ],
  Position: [
    ['latitude', 1, 'float', null, REQ], ['longitude', 2, 'float', null, REQ], ['bearing', 3, 'float'],
    ['odometer', 4, 'double'], ['speed', 5, 'float'],
  ],
  TripDescriptor: [
    ['trip_id', 1, 'string'], ['route_id', 5, 'string'], ['direction_id', 6, 'uint32'], ['start_time', 2, 'string'],
    ['start_date', 3, 'string'], ['schedule_relationship', 4, 'enum', 'TripScheduleRelationship'],
  ],
  VehicleDescriptor: [
    ['id', 1, 'string'], ['label', 2, 'string'], ['license_plate', 3, 'string'],
    ['wheelchair_accessible', 4, 'enum', 'WheelchairAccessible'],
  ],
  Alert: [
    ['active_period', 1, 'message', 'TimeRange', R], ['communication_period', 2, 'message', 'TimeRange', R],
    ['impact_period', 3, 'message', 'TimeRange', R], ['informed_entity', 5, 'message', 'EntitySelector', R],
    ['cause', 6, 'enum', 'Cause'], ['effect', 7, 'enum', 'Effect'], ['url', 8, 'message', 'TranslatedString'],
    ['header_text', 10, 'message', 'TranslatedString'], ['description_text', 11, 'message', 'TranslatedString'],
    ['tts_header_text', 12, 'message', 'TranslatedString'], ['tts_description_text', 13, 'message', 'TranslatedString'],
    ['severity_level', 14, 'enum', 'SeverityLevel'], ['cause_detail', 17, 'message', 'TranslatedString'],
    ['effect_detail', 18, 'message', 'TranslatedString'],
  ],
  TimeRange: [['start', 1, 'uint64'], ['end', 2, 'uint64']],
  EntitySelector: [
    ['agency_id', 1, 'string'], ['route_id', 2, 'string'], ['route_type', 3, 'int32'],
    ['trip', 4, 'message', 'TripDescriptor'], ['stop_id', 5, 'string'], ['direction_id', 6, 'uint32'],
  ],
  TranslatedString: [['translation', 1, 'message', 'Translation', R]],
  Translation: [['text', 1, 'string', null, REQ], ['language', 2, 'string']],
};

export class ProtobufError extends Error {}

const fieldsOf = new Map(Object.entries(MESSAGES).map(([name, fields]) => [name, new Map(fields.map((f) => [f[0], f]))]));

class Writer {
  constructor() {
    this.parts = [];
    this.length = 0;
  }

  push(buf) {
    this.parts.push(buf);
    this.length += buf.length;
  }

  varint(value) {
    // int32/int64 ujemne idą jako 64-bitowe uzupełnienie do dwóch (10 bajtów), jak w protobuf.
    let v = BigInt.asUintN(64, BigInt(value));
    const out = [];
    do {
      let byte = Number(v & 0x7fn);
      v >>= 7n;
      if (v > 0n) byte |= 0x80;
      out.push(byte);
    } while (v > 0n);
    this.push(Buffer.from(out));
  }

  tag(number, wire) {
    this.varint((number << 3) | wire);
  }

  result() {
    return Buffer.concat(this.parts, this.length);
  }
}

function integer(value, at, { min, max }) {
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new ProtobufError(`${at}: oczekiwano liczby całkowitej, jest ${JSON.stringify(value)}`);
  if (value < min || value > max) throw new ProtobufError(`${at}: ${value} poza zakresem typu`);
  return value;
}

const RANGES = {
  int32: { min: -(2 ** 31), max: 2 ** 31 - 1 },
  uint32: { min: 0, max: 2 ** 32 - 1 },
  int64: { min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER },
  uint64: { min: 0, max: Number.MAX_SAFE_INTEGER },
};

function writeScalar(w, [name, number, type, target], value, at) {
  switch (type) {
    case 'string': {
      // Napis musi być napisem: obiekt w tym miejscu dał kiedyś „[object Object]” w kanale.
      if (typeof value !== 'string') throw new ProtobufError(`${at}: oczekiwano napisu, jest ${typeof value}`);
      const buf = Buffer.from(value, 'utf8');
      w.tag(number, WIRE.LEN);
      w.varint(buf.length);
      w.push(buf);
      return;
    }
    case 'bool':
      if (typeof value !== 'boolean') throw new ProtobufError(`${at}: oczekiwano wartości logicznej`);
      w.tag(number, WIRE.VARINT);
      w.varint(value ? 1 : 0);
      return;
    case 'int32': case 'uint32': case 'int64': case 'uint64':
      w.tag(number, WIRE.VARINT);
      w.varint(integer(value, at, RANGES[type]));
      return;
    case 'float': case 'double': {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new ProtobufError(`${at}: oczekiwano liczby`);
      const buf = Buffer.alloc(type === 'float' ? 4 : 8);
      if (type === 'float') buf.writeFloatLE(value, 0);
      else buf.writeDoubleLE(value, 0);
      w.tag(number, type === 'float' ? WIRE.I32 : WIRE.I64);
      w.push(buf);
      return;
    }
    case 'enum': {
      const values = ENUMS[target];
      if (typeof value !== 'string' || !(value in values)) throw new ProtobufError(`${at}: nieznana wartość wyliczenia ${target}: ${JSON.stringify(value)}`);
      w.tag(number, WIRE.VARINT);
      w.varint(values[value]);
      return;
    }
    default:
      throw new ProtobufError(`${at}: nieobsługiwany typ ${type}`);
  }
}

function writeMessage(w, typeName, obj, at) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) throw new ProtobufError(`${at}: oczekiwano wiadomości ${typeName}`);
  const fields = fieldsOf.get(typeName);
  for (const key of Object.keys(obj)) {
    if (!fields.has(key)) throw new ProtobufError(`${at}: pole „${key}” nie istnieje w ${typeName}`);
  }
  // Pola w kolejności numerów — ten sam obiekt daje zawsze te same bajty.
  const ordered = [...fields.values()].sort((a, b) => a[1] - b[1]);
  for (const field of ordered) {
    const [name, number, type, target, card] = field;
    const value = obj[name];
    if (value === undefined || value === null) {
      if (card === REQ) throw new ProtobufError(`${at}: brak wymaganego pola ${typeName}.${name}`);
      continue;
    }
    const items = card === R ? value : [value];
    if (card === R && !Array.isArray(value)) throw new ProtobufError(`${at}.${name}: pole powtarzane musi być tablicą`);
    items.forEach((item, i) => {
      const where = card === R ? `${at}.${name}[${i}]` : `${at}.${name}`;
      if (type === 'message') {
        const inner = new Writer();
        writeMessage(inner, target, item, where);
        const buf = inner.result();
        w.tag(number, WIRE.LEN);
        w.varint(buf.length);
        w.push(buf);
      } else writeScalar(w, field, item, where);
    });
  }
}

/** Obiekt `FeedMessage` (pola z `.proto`) → bajty protobuf. */
export function encodeFeed(message) {
  const w = new Writer();
  writeMessage(w, 'FeedMessage', message, 'FeedMessage');
  return w.result();
}

/**
 * Najkrótszy zapis dziesiętny, który po zaokrągleniu do float32 daje tę samą wartość —
 * tak protobuf wypisuje pola `float` w JSON. Dzięki temu JSON pokazuje dokładnie to,
 * co jest w protobufie, a nie wartość sprzed zaokrąglenia.
 */
export function float32Json(x) {
  const f = Math.fround(x);
  for (let p = 1; p <= 9; p++) {
    const s = Number(f.toPrecision(p));
    if (Math.fround(s) === f) return s;
  }
  return f;
}

function jsonOf(typeName, obj) {
  const out = {};
  for (const [name, , type, target, card] of MESSAGES[typeName]) {
    const value = obj[name];
    if (value === undefined || value === null) continue;
    const conv = (v) => (type === 'message' ? jsonOf(target, v) : type === 'float' ? float32Json(v) : v);
    out[name] = card === R ? value.map(conv) : conv(value);
  }
  return out;
}

/**
 * Zapis JSON protokołu (nazwy pól z `.proto`, wyliczenia nazwami, kolejność deklaracji).
 * Najpierw koduje wiadomość, więc JSON nigdy nie pokaże czegoś, czego koder by nie przyjął.
 */
export function feedJson(message) {
  encodeFeed(message);
  return jsonOf('FeedMessage', message);
}

/** Jedno wywołanie dla kanału: bajty i JSON tej samej wiadomości. */
export function encodeBoth(message) {
  return { pb: encodeFeed(message), json: jsonOf('FeedMessage', message) };
}
