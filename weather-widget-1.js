// Weather widget using BOM's newer backend (api.bom.gov.au/apikey/v1).
// The old api.weather.bom.gov.au/v1 API started returning HTTP 403 on 9 Dec 2026.
// This newer API is also undocumented and may change or be blocked without notice.
//
// Run it inside the Scriptable app to see a step-by-step log of every request.

// ===== Config =====
const DEBUG = config.runsInWidget ? 0 : 1;
const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // re-look-up a suburb weekly
const MAX_STATIONS_TO_TRY = 5;

// ===== Small helpers =====
function pick(obj, ...paths) {
  for (const path of paths) {
    let v = obj;
    for (const k of path.split('.')) {
      if (v == null) break;
      v = v[k];
    }
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}

// Every object anywhere under obj that has the given key
function collectWithKey(obj, key, out = []) {
  if (!obj || typeof obj !== 'object') return out;
  if (Object.prototype.hasOwnProperty.call(obj, key)) out.push(obj);
  for (const v of Object.values(obj)) collectWithKey(v, key, out);
  return out;
}

function round1(n) { return n == null ? undefined : Math.round(n * 10) / 10; }
function round0(n) { return n == null ? undefined : Math.round(n); }
function localDateStr(d, tz) { return d.toLocaleDateString('en-CA', { timeZone: tz }); }

const STATE_ABBREV = {
  'new south wales': 'NSW', 'victoria': 'VIC', 'queensland': 'QLD',
  'south australia': 'SA', 'western australia': 'WA', 'tasmania': 'TAS',
  'northern territory': 'NT', 'australian capital territory': 'ACT',
};
function stateAbbrev(s) {
  if (!s) return '';
  return STATE_ABBREV[s.toLowerCase()] || s.toUpperCase();
}

// ===== BOM API client =====
class BomApi {
  static BASE = 'https://api.bom.gov.au/apikey/v1';
  // Reports say plain requests 404 without an Accept header and a non-empty user agent.
  static HEADERS = {
    'Accept': 'application/json',
    'User-Agent': 'ScriptableWeatherWidget/1.0',
  };

  constructor(debug = 0) { this.debug = debug; }

  log(...parts) { if (this.debug) console.log(parts.join(' ')); }

  async getJson(path) {
    const url = BomApi.BASE + path;
    this.log('GET', url);
    const req = new Request(url);
    req.headers = BomApi.HEADERS;
    req.timeoutInterval = 20;
    const body = await req.loadString();
    const status = req.response && req.response.statusCode;
    const shortPath = path.split('?')[0];
    if (status && status >= 400) {
      throw new Error(`HTTP ${status} ${shortPath}`);
    }
    try {
      return JSON.parse(body);
    } catch (e) {
      throw new Error(`Bad JSON from ${shortPath}`);
    }
  }

  async searchPlaces(name) {
    const q = encodeURIComponent(name);
    const data = await this.getJson(
      `/locations/places/autocomplete?name=${q}&limit=5&website-sort=true&include-states=true&include-districts=true`);
    return (data && data.candidates) || [];
  }

  async placeDetails(placeId) {
    const data = await this.getJson(
      `/locations/places/details/place/${placeId}` +
      `?filter=nearby_type:bom_stn,elevation:300,capability:SENSOR_TEMPERATURE_DB,match_coastal_status:true` +
      `&radius=100000&nearby_limit=10`);
    return data && data.place;
  }

  async forecastDaily(x, y, tz) {
    const data = await this.getJson(`/forecasts/daily/${x}/${y}?timezone=${encodeURIComponent(tz)}`);
    return pick(data, 'fcst.daily') || [];
  }

  // step is '1hourly' or '3hourly'
  async forecastSteps(x, y, tz, step = '1hourly') {
    const data = await this.getJson(`/forecasts/${step}/${x}/${y}?timezone=${encodeURIComponent(tz)}`);
    const fcst = data && data.fcst;
    if (Array.isArray(fcst)) return fcst.flatMap(d => d[step] || []);
    if (fcst && Array.isArray(fcst[step])) return fcst[step];
    return [];
  }

  async astro(lat, lon) {
    return this.getJson(`/forecasts/astro/${lon}/${lat}`);
  }

  async observation(stationId) {
    return this.getJson(`/observations/latest/${stationId}/atm/surf_air?include_qc_results=false`);
  }
}

// ===== Location lookup (cached) =====
const fm = FileManager.local();
const CACHE_PATH = fm.joinPath(fm.documentsDirectory(), 'bom-newapi-cache.json');

function readCache() {
  try {
    if (fm.fileExists(CACHE_PATH)) return JSON.parse(fm.readString(CACHE_PATH));
  } catch (e) { /* ignore a corrupt cache */ }
  return {};
}

function writeCache(cache) {
  try { fm.writeString(CACHE_PATH, JSON.stringify(cache)); } catch (e) { /* ignore */ }
}

// GPS -> suburb name -> BOM place -> forecast grid cell + nearby stations.
// The new API has no lat/lon search, so we go through the suburb name.
async function resolvePlace(api) {
  Location.setAccuracyToThreeKilometers();
  const loc = await Location.current();
  const geo = await Location.reverseGeocode(loc.latitude, loc.longitude);
  const g = (geo && geo[0]) || {};
  const suburb = g.locality || g.subLocality || g.subAdministrativeArea;
  const state = stateAbbrev(g.administrativeArea);
  if (!suburb) throw new Error('Could not name your location');
  const key = `${suburb}|${state}`.toLowerCase();

  const cache = readCache();
  const hit = cache[key];
  if (hit && Date.now() - hit.savedAt < CACHE_MAX_AGE_MS) {
    api.log('Using cached place for', key);
    return { key, ...hit };
  }

  let candidates = await api.searchPlaces(`${suburb} ${state}`.trim());
  if (candidates.length === 0) candidates = await api.searchPlaces(suburb);
  if (candidates.length === 0) throw new Error(`No BOM place for ${suburb}`);
  const want = suburb.toLowerCase();
  const best = candidates.find(c => JSON.stringify(c).toLowerCase().includes(want)) || candidates[0];
  api.log('Chose place', best.id, JSON.stringify(best).slice(0, 200));

  const place = await api.placeDetails(best.id);
  if (!place) throw new Error('No place details');
  const x = pick(place, 'gridcells.forecast.x');
  const y = pick(place, 'gridcells.forecast.y');
  if (x == null || y == null) throw new Error('No forecast grid for place');

  const stations = [];
  const addStation = s => {
    if (s && s.id != null && !stations.some(t => t.id === String(s.id))) {
      stations.push({ id: String(s.id), name: s.name });
    }
  };
  addStation(pick(place, 'location_hierarchy.nearest'));
  for (const s of pick(place, 'location_hierarchy.nearby') || []) addStation(s);

  const info = {
    savedAt: Date.now(),
    placeId: best.id,
    placeName: suburb,
    x, y,
    timezone: place.timezone || 'Australia/Sydney',
    lat: pick(place, 'coordinate.latitude') ?? loc.latitude,
    lon: pick(place, 'coordinate.longitude') ?? loc.longitude,
    stations,
    stationId: null,
  };
  cache[key] = info;
  writeCache(cache);
  return { key, ...info };
}

// Tries the remembered station first, then the others, until one reports a temperature.
async function fetchObservation(api, info) {
  const remembered = info.stationId && (info.stations.find(s => s.id === info.stationId) || { id: info.stationId });
  const order = remembered
    ? [remembered, ...info.stations.filter(s => s.id !== info.stationId)]
    : info.stations;
  let lastErr;
  for (const s of order.slice(0, MAX_STATIONS_TO_TRY)) {
    try {
      const data = await api.observation(s.id);
      if (pick(data, 'obs.temp.dry_bulb_1min_cel') != null) {
        if (info.stationId !== s.id) {
          const cache = readCache();
          if (cache[info.key]) { cache[info.key].stationId = s.id; writeCache(cache); }
        }
        return data;
      }
      lastErr = new Error(`No temp at stn ${s.id}`);
    } catch (e) {
      lastErr = e;
      api.log('Station', s.id, 'failed:', e.message);
    }
  }
  throw lastErr || new Error('No nearby stations');
}

// ===== Adapters: new API -> the shapes the widgets used before =====
function adaptObservation(data) {
  if (!data) return null;
  const windMps = pick(data, 'obs.wind.speed_10m_mps');
  return {
    temp: round1(pick(data, 'obs.temp.dry_bulb_1min_cel')),
    temp_feels_like: round1(pick(data, 'obs.temp.apparent_1min_cel')),
    humidity: round0(pick(data, 'obs.temp.rel_hum_percent')),
    rain_since_9am: round1(pick(data, 'obs.precip.since_0900lct_total_mm')),
    wind: {
      direction: pick(data, 'obs.wind.dirn_10m_ord'),
      speed_kilometre: windMps == null ? undefined : Math.round(windMps * 3.6),
    },
    station: { name: pick(data, 'stn.identity.bom_stn_name') },
    max_temp: { value: round1(pick(data, 'obs.temp.dry_bulb_max_cel')) },
  };
}

// Drops past days, so [0] is today and [1] is tomorrow.
function adaptDaily(list) {
  const now = Date.now();
  return list.map(d => {
    const sa = pick(d, 'atm.surf_air') || {};
    return {
      date: d.date_utc,
      temp_max: round0(pick(sa, 'temp_max_cel')),
      temp_min: round0(pick(sa, 'temp_min_cel')),
      rain: {
        chance: round0(pick(sa, 'precip.any_probability_percent')),
        amount: { max: round1(pick(sa, 'precip.exceeding_25percentchance_total_mm', 'precip.exceeding_50percentchance_total_mm')) },
      },
      astronomical: {
        sunrise_time: pick(d, 'astro.sunrise_utc'),
        sunset_time: pick(d, 'astro.sunset_utc'),
      },
    };
  }).filter(d => !d.date || new Date(d.date).getTime() + 24 * 3600e3 > now);
}

// Drops past hours, so [0] is the current hour.
function adaptHourly(list, stepHours = 1) {
  const now = Date.now();
  return list.map(h => {
    const sa = pick(h, 'atm.surf_air') || {};
    // 1-hourly entries have no rain fields; 3-hourly ones use precip_any_probability_percent.
    const chance = pick(sa, 'precip.precip_any_probability_percent', 'precip.any_probability_percent');
    // 25%-chance amount = upper end of BOM's "possible rainfall" range (what the old API called amount.max)
    const amount = pick(sa, 'precip.exceeding_25percentchance_total_mm', 'precip.exceeding_50percentchance_total_mm');
    // 1-hourly entries have time_utc; 3-hourly ones have start_time_utc/end_time_utc
    const time = h.time_utc || h.start_time_utc;
    const end = h.end_time_utc ? new Date(h.end_time_utc).getTime()
      : time ? new Date(time).getTime() + stepHours * 3600e3 : 0;
    return {
      time,
      end,
      temp: sa.temp_cel,
      uv: round0(pick(sa, 'radiation.uv_clear_sky_code')),
      rain: chance == null ? null : { chance: round0(chance), amount: { max: round1(amount) } },
    };
  }).filter(h => h.time && h.end > now); // keep the step we're in now and later ones
}

// Daily sunrise/sunset are often null; fill today's from the astro endpoint.
function fillAstro(daily, astroData, tz) {
  if (!daily.length || !astroData) return;
  const today = daily[0];
  if (today.astronomical.sunrise_time && today.astronomical.sunset_time) return;
  const entries = collectWithKey(astroData, 'sunrise_utc');
  if (!entries.length) return;
  const todayStr = localDateStr(new Date(), tz);
  const match = entries.find(e => e.sunrise_utc && localDateStr(new Date(e.sunrise_utc), tz) === todayStr) || entries[0];
  today.astronomical = { sunrise_time: match.sunrise_utc, sunset_time: match.sunset_utc };
}

// Fetches everything in parallel; a failed part comes back null with its error in `errors`.
// withRain: also fetch the 3-hourly forecast, since the 1-hourly one has no rain fields
async function loadWeather(api, { withRain = false } = {}) {
  const info = await resolvePlace(api);
  const errors = [];
  const safe = (label, promise) => promise.catch(e => {
    errors.push(`${label}: ${e.message}`);
    api.log(label, 'failed:', e.message);
    return null;
  });
  const [obsRaw, dailyRaw, hourlyRaw, astroRaw, threeHourlyRaw] = await Promise.all([
    safe('obs', fetchObservation(api, info)),
    safe('daily', api.forecastDaily(info.x, info.y, info.timezone)),
    safe('hourly', api.forecastSteps(info.x, info.y, info.timezone, '1hourly')),
    safe('astro', api.astro(info.lat, info.lon)),
    withRain ? safe('3hourly', api.forecastSteps(info.x, info.y, info.timezone, '3hourly')) : null,
  ]);
  const daily = dailyRaw ? adaptDaily(dailyRaw) : null;
  if (daily) fillAstro(daily, astroRaw, info.timezone);
  if (api.debug && hourlyRaw) {
    console.log(`Raw hourly: ${hourlyRaw.length} entries. First entry:\n` + JSON.stringify(hourlyRaw[0], null, 1).slice(0, 2500));
  }
  const result = {
    info,
    obs: adaptObservation(obsRaw),
    daily,
    hourly: hourlyRaw ? adaptHourly(hourlyRaw, 1) : null,
    threeHourly: threeHourlyRaw ? adaptHourly(threeHourlyRaw, 3) : null,
    errors,
  };
  // Rain timeline: whichever stepped forecast actually has rain data
  const hasRain = list => list && list.some(x => x.rain);
  result.rainSteps = hasRain(result.hourly) ? result.hourly
    : hasRain(result.threeHourly) ? result.threeHourly
    : [];
  if (api.debug && threeHourlyRaw) {
    console.log(`Raw 3-hourly: ${threeHourlyRaw.length} entries. First entry:\n` + JSON.stringify(threeHourlyRaw[0], null, 1).slice(0, 2500));
  }
  if (api.debug) {
    for (const [label, h] of [['1-hourly', result.hourly], ['3-hourly', result.threeHourly]]) {
      if (!h) continue;
      const withRainData = h.filter(x => x.rain);
      const maxChance = withRainData.reduce((m, x) => Math.max(m, x.rain.chance ?? 0), 0);
      console.log(`${label}: ${h.length} steps, ${h.length ? h[0].time + ' to ' + h[h.length - 1].time : ''}. ` +
        `Rain chance found in ${withRainData.length} of them, highest ${maxChance}%.`);
    }
  }
  if (api.debug) {
    console.log(JSON.stringify({ ...result, daily: daily && daily.slice(0, 2), hourly: result.hourly && result.hourly.slice(0, 3), threeHourly: result.threeHourly && result.threeHourly.slice(0, 3), rainSteps: undefined }, null, 2));
  }
  return result;
}

function addErrorText(container, message, size = 10) {
  const t = container.addText(message);
  t.font = Font.systemFont(size);
  t.minimumScaleFactor = 0.6;
  t.lineLimit = 3;
  return t;
}

// ===== Widgets =====

// Create home screen widget
async function createHomeWidget() {
  const widget = new ListWidget();
  widget.backgroundColor = new Color("#1c1c1e");

  try {
    const { obs, errors } = await loadWeather(api);

    if (!obs) {
      const errorText = addErrorText(widget, `No weather data\n${errors[0] || ''}`, 12);
      errorText.textColor = Color.white();
      return widget;
    }

    // Station name
    if (obs.station && obs.station.name) {
      const stationText = widget.addText(obs.station.name);
      stationText.textColor = Color.white();
      stationText.font = Font.boldSystemFont(12);
      stationText.minimumScaleFactor = 0.8;
      widget.addSpacer(4);
    }

    // Temperature (large)
    if (obs.temp !== undefined) {
      const tempStack = widget.addStack();
      const tempText = tempStack.addText(`${obs.temp}°`);
      tempText.textColor = Color.white();
      tempText.font = Font.boldSystemFont(48);
      widget.addSpacer(8);
    }

    // Feels like
    if (obs.temp_feels_like !== undefined) {
      const feelsText = widget.addText(`Feels like ${obs.temp_feels_like}°C`);
      feelsText.textColor = Color.gray();
      feelsText.font = Font.systemFont(12);
      widget.addSpacer(4);
    }

    // Humidity and Rain
    const detailsStack = widget.addStack();
    detailsStack.layoutHorizontally();

    if (obs.humidity !== undefined) {
      const humidityText = detailsStack.addText(`💧 ${obs.humidity}%`);
      humidityText.textColor = Color.white();
      humidityText.font = Font.systemFont(12);
      detailsStack.addSpacer(12);
    }

    if (obs.rain_since_9am !== undefined) {
      const rainText = detailsStack.addText(`🌧 ${obs.rain_since_9am}mm`);
      rainText.textColor = Color.white();
      rainText.font = Font.systemFont(12);
    }

    widget.addSpacer(4);

    // Wind
    if (obs.wind && obs.wind.speed_kilometre !== undefined) {
      const windText = widget.addText(`💨 ${obs.wind.direction || 'N/A'} ${obs.wind.speed_kilometre} km/h`);
      windText.textColor = Color.white();
      windText.font = Font.systemFont(12);
    }

    widget.addSpacer();

    // Update time
    const now = new Date();
    const timeText = widget.addText(`Updated ${now.toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit' })}`);
    timeText.textColor = Color.gray();
    timeText.font = Font.systemFont(9);

  } catch (err) {
    const errorText = addErrorText(widget, `Error: ${err.message}`, 12);
    errorText.textColor = Color.red();
  }

  return widget;
}

// Create lock screen rectangular widget
async function createLockScreenRectWidget() {
  const widget = new ListWidget();

  try {
    const { obs, daily, errors } = await loadWeather(api);

    if (!obs || obs.temp === undefined || obs.humidity === undefined) {
      addErrorText(widget, errors[0] || 'No data');
      return widget;
    }

    const coolerOutput = calculateEvapCoolerOutput(obs.temp, obs.humidity);

    // Temp and Humidity
    let tempAndHumidityStack = widget.addStack();

    tempAndHumidityStack.addSpacer(); // left spacer to center
    const actualText = tempAndHumidityStack.addText(`${obs.temp}° 💧${obs.humidity}%`);
    actualText.font = Font.boldSystemFont(16);
    tempAndHumidityStack.addSpacer(); // right spacer to center

    let coolerTempAndHumidityStack = widget.addStack();

    coolerTempAndHumidityStack.addSpacer(); // left spacer to center
    const evapText = coolerTempAndHumidityStack.addText(`${coolerOutput.temp}° 💧${coolerOutput.humidity}%`);
    evapText.font = Font.systemFont(14);
    evapText.textColor = Color.blue();
    coolerTempAndHumidityStack.addSpacer(); // right spacer to center

    // Max Temps (forecast max for the whole day)
    const maxToday = daily && daily[0] ? daily[0].temp_max : undefined;
    const maxTomorrow = daily && daily[1] ? daily[1].temp_max : undefined;

    widget.addSpacer(4);
    let maxTempsStack = widget.addStack();
    maxTempsStack.addSpacer(); // left spacer to center

    const maxTempTextToday = maxTempsStack.addText(`To: ${maxToday ?? '--'}°`);
    maxTempTextToday.font = Font.systemFont(14);

    const maxTempTextTomorrow = maxTempsStack.addText(` Tm: ${maxTomorrow ?? '--'}°`);
    maxTempTextTomorrow.font = Font.systemFont(14);

    maxTempsStack.addSpacer(); // right spacer to center

  } catch (err) {
    addErrorText(widget, err.message || 'Error');
  }

  return widget;
}

// Create lock screen circular widget
async function createLockScreenCircularWidget() {
  const widget = new ListWidget();
  const stack = widget.addStack();
  stack.layoutVertically();
  stack.centerAlignContent();

  let label = "--°";
  try {
    const { obs } = await loadWeather(api);
    if (obs && obs.temp !== undefined) label = `${obs.temp}°`;
  } catch (err) {
    // keep "--°"
  }

  const tempText = stack.addText(label);
  tempText.font = Font.systemFont(18);
  tempText.centerAlignText();

  return widget;
}

function calculateWetBulb(tempC, humidity) {
    const T = tempC;
    const RH = humidity;

    // Stull's formula for wet bulb temperature
    const Tw = T * Math.atan(0.151977 * Math.sqrt(RH + 8.313659)) +
                Math.atan(T + RH) - Math.atan(RH - 1.676331) +
                0.00391838 * Math.pow(RH, 1.5) * Math.atan(0.023101 * RH) -
                4.686035;

    return Tw;
}

function calculateEvapCoolerOutput(tempC, humidity, efficiency = 0.85) {
    const wetBulb = calculateWetBulb(tempC, humidity);

    // Output temperature (assuming 85% efficiency)
    const outputTemp = tempC - (efficiency * (tempC - wetBulb));

    // Approximate output humidity (increases significantly)
    // Using saturation curve approximation
    const tempDrop = tempC - outputTemp;
    const humidityIncrease = tempDrop * 5; // Rough approximation
    const outputHumidity = Math.min(95, humidity + humidityIncrease);

    return {
    temp: Math.round(outputTemp * 10) / 10,
    humidity: Math.round(outputHumidity)
    };
}

function getNextRainTime(hourlyData, dailyData, threshold = 25, timeZone = 'Australia/Sydney') {
  const optionsDay = { weekday: 'short', timeZone }; // e.g., "Sun"
  const optionsTime = { hour: '2-digit', minute: '2-digit', hour12: false, timeZone };

  // 1️⃣ Check hourly forecast first
  const nextHourlyRain = hourlyData.find(hour => hour.rain && hour.rain.chance >= threshold);
  if (nextHourlyRain) {
    const date = new Date(nextHourlyRain.time);
    const day = date.toLocaleDateString('en-AU', optionsDay);
    const time = date.toLocaleTimeString('en-AU', optionsTime);
    const mm = nextHourlyRain.rain.amount.max ?? 0;
    return `${day} ${time} ${mm}mm`; // e.g., "Sun 16:00 3mm"
  }

  // 2️⃣ Fallback to daily forecast
  const nextDailyRain = dailyData.find(day => day.rain && day.rain.chance >= threshold);
  if (nextDailyRain) {
    const date = new Date(nextDailyRain.date);
    const day = date.toLocaleDateString('en-AU', optionsDay);
    const mm = nextDailyRain.rain.amount.max ?? 0;
    return `${day} ${mm}mm`; // e.g., "Sun 5mm"
  }

  return 'none'; // no rain expected
}

const api = new BomApi(DEBUG);

// Main execution
if (config.runsInWidget) {
  let widget;

  if (config.widgetFamily === 'accessoryRectangular') {
    // Lock screen rectangular widget (2 spaces wide)
    widget = await createLockScreenRectWidget();
  } else if (config.widgetFamily === 'accessoryCircular') {
    // Lock screen circular widget
    widget = await createLockScreenCircularWidget();
  } else {
    // Home screen widget
    widget = await createHomeWidget();
  }

  // Open BOM app when tapped
  widget.url = "bomweather://";

  // Request refresh every 15 minutes
  widget.refreshAfterDate = new Date(Date.now() + 1000 * 60 * 15);

  Script.setWidget(widget);
} else {
  // Preview (check the log for each request and the parsed data)
  const widget = await createLockScreenRectWidget();
  widget.presentMedium();
}

Script.complete();
