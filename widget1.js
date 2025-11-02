// WeatherApi class - stateless API client
class WeatherApi {
  static API_BASE = 'https://api.weather.bom.gov.au/v1';

  constructor(debug = 0) {
    this.debug = debug;
  }

  async _fetchJson(url) {
    if (this.debug >= 1) {
      console.log('Fetching:', url);
    }
    const req = new Request(url);
    const result = await req.loadJSON();
    if (result.metadata && result.metadata.response_timestamp) {
      this.responseTimestamp = result.metadata.response_timestamp;
    }
    return result;
  }

  async search(searchQuery) {
    if (!searchQuery) return [];
    
    // The search API doesn't like the dash character
    searchQuery = searchQuery[0] + searchQuery.slice(1).replace(/-/g, '+');
    const data = await this._fetchJson(`${WeatherApi.API_BASE}/locations?search=${searchQuery}`);
    return data.data || [];
  }

  async observations(geohash) {
    if (!geohash) {
      throw new Error('geohash is required');
    }
    
    const url = `${WeatherApi.API_BASE}/locations/${geohash}/observations`;
    const result = await this._fetchJson(url);
    return result.data || null;
  }

  async forecastHourly(geohash) {
    if (!geohash) {
      throw new Error('geohash is required');
    }
    
    const url = `${WeatherApi.API_BASE}/locations/${geohash}/forecasts/hourly`;
    const result = await this._fetchJson(url);
    return result.data || null;
  }

  async forecastDaily(geohash) {
    if (!geohash) {
      throw new Error('geohash is required');
    }

    const url = `${WeatherApi.API_BASE}/locations/${geohash}/forecasts/daily`;
    const result = await this._fetchJson(url);
    return result.data || null;
  }
}

async function getGeoHashForPosition(lat, lon) {  
  const searchQuery = `${lat},${lon}`;
  const results = await api.search(searchQuery);
  
  if (results.length === 0) {
    return null;
  }

  const firstResult = results[0];
  const geohash = firstResult.geohash.slice(0, 6);
  
  return geohash;
}

// Create home screen widget
async function createHomeWidget() {
  const widget = new ListWidget();
  widget.setPadding(12, 12, 12, 12);
  
  try {
    Location.setAccuracyToThreeKilometers();
    const location = await Location.current();
    const lat = location.latitude;
    const lon = location.longitude;
    
    const geohash = await getGeoHashForPosition(lat, lon);
    const obs = await api.observations(geohash);
    const coolerOutput = calculateEvapCoolerOutput(obs.temp, obs.humidity);
    const forecastHourly = await api.forecastHourly(geohash);
    const forecastDaily = await api.forecastDaily(geohash);
    
    if (!obs || !forecastDaily || !forecastHourly) {
      const errorText = widget.addText("No data available");
      errorText.font = Font.systemFont(14);
      return widget;
    }
    
    // Helper function for weather icons
    function getWeatherIcon(descriptor) {
      const icons = {
        'sunny': '☀️',
        'mostly_sunny': '🌤',
        'partly_cloudy': '⛅️',
        'cloudy': '☁️',
        'light_shower': '🌦',
        'shower': '🌧',
        'rain': '🌧',
        'fog': '🌫',
        'wind': '💨',
        'snow': '❄️',
        'light_snow': '🌨',
        'hail': '🧊'
      };
      return icons[descriptor] || '🌤';
    }
    
    // Get widget family (size)
    const widgetFamily = config.widgetFamily || "large";

    function addStat(row, label, value, fontSize, color = null) {
      const stack = row.addStack();
      stack.layoutVertically();
      stack.spacing = 1;
      const lbl = stack.addText(label);
      lbl.font = Font.semiboldSystemFont(fontSize);
      lbl.textOpacity = 0.6;
      const val = stack.addText(value);
      val.font = Font.boldSystemFont(fontSize+3);
      if (color) val.textColor = new Color(color);
      row.addSpacer();
    }
    
    // Today's Key Stats in two rows
    // Row 1: Current, Max, Min
    let row1 = widget.addStack();
    row1.layoutHorizontally();
    row1.spacing = 10;

    // Add NOW, MAX, MIN, FEELS
    addStat(row1, "NOW", `${obs.temp}°`, 13);
    addStat(row1, "MAX", `${obs.max_temp.value}°`, 13, "#FF6B6B");

    if (widgetFamily !== "small") {
      addStat(row1, "MIN", `${obs.min_temp.value}°`, 13, "#4ECDC4");
      addStat(row1, "FEELS", `${obs.temp_feels_like}°`, 13);
    }
    
    widget.addSpacer(12);
    
    // Row 2: Wind, Gust, Rain in pills/badges
    // === ROW 2: HUMID, WIND, RAIN SINCE 9 ===
    let row2 = widget.addStack();
    row2.layoutHorizontally();
    row2.spacing = 10;

    // Add HUMID, WIND, and RAIN SINCE 9AM
    addStat(row2, "HUMID", `${obs.humidity}%`, 13, "#D4A017");
    if (widgetFamily === "small") {
      addStat(row2, "MIN", `${obs.min_temp.value}°`, 13, "#4ECDC4");
    }
    if (widgetFamily !== "small") {
      addStat(row2, "WIND", `${obs.wind.direction} ${obs.wind.speed_kilometre}km/h`, 13);
      addStat(row2, "🌧 SINCE 9AM", `${obs.rain_since_9am}mm`, 13);
    }

    widget.addSpacer(12);
    
    // Evaporative Cooler Output
    let coolerStack = widget.addStack();
    const coolerText = coolerStack.addText(`Evaporative Cooler: ${coolerOutput.temp}° 💧${coolerOutput.humidity}%`);
    coolerText.font = Font.systemFont(widgetFamily === "small" ? 13 : 16);
    coolerText.textColor = new Color("#4ECDC4");
    coolerStack.addSpacer();
    
    // For small widgets, stop here to avoid clipping
    if (widgetFamily === "small") {
      return widget;
    }
    
    widget.addSpacer(12);
    
    // Sun
    let sunStack = widget.addStack();
    sunStack.layoutHorizontally();
    const uvText = sunStack.addText(`☀️ UV ${forecastHourly[0].uv}`);
    uvText.font = Font.systemFont(16);
    
    sunStack.addSpacer(10);

    // Sunrise and Sunset
    const sunriseTime = new Date(forecastDaily[0].astronomical.sunrise_time);
    const sunsetTime = new Date(forecastDaily[0].astronomical.sunset_time);
    const sunriseTime24 = sunriseTime.toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit', hour12: false });
    const sunsetTime24 = sunsetTime.toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit', hour12: false });
    
    const sunriseText = sunStack.addText(`☀️↑ ${sunriseTime24}`);
    sunriseText.font = Font.systemFont(16);
    
    sunStack.addSpacer(10);
    
    const sunsetText = sunStack.addText(`☀️↓ ${sunsetTime24}`);
    sunsetText.font = Font.systemFont(16);
    
    sunStack.addSpacer();
    
    // For medium widgets, stop here
    if (widgetFamily === "medium") {
      return widget;
    }
    
    widget.addSpacer(12);
    
    // Rain forecast and fire danger
    let rainFireStack = widget.addStack();
    rainFireStack.layoutHorizontally();
    
    const nextRain = getNextRainTime(forecastHourly, forecastDaily, 25);
    const rainText = rainFireStack.addText(`🌧 next ${nextRain}`);
    rainText.font = Font.systemFont(16);
    
    rainFireStack.addSpacer(16);
    
    if (forecastDaily[0].fire_danger) {
      const fireText = rainFireStack.addText(`🔥 ${forecastDaily[0].fire_danger}`);
      fireText.font = Font.systemFont(16);
    }
    
    rainFireStack.addSpacer();
    
    widget.addSpacer(12);
    
    // 7-day forecast (starting from tomorrow)
    let forecastStack = widget.addStack();
    forecastStack.layoutHorizontally();
    forecastStack.spacing = 6;
    
    for (let i = 1; i < Math.min(8, forecastDaily.length); i++) {
      if (forecastDaily[i]) {
        let dayStack = forecastStack.addStack();
        dayStack.layoutVertically();
        dayStack.spacing = 2;
        dayStack.centerAlignContent();
        
        const date = new Date(forecastDaily[i].date);
        const dayName = date.toLocaleDateString('en-AU', { weekday: 'short', timeZone: 'Australia/Sydney' });
        
        const dayText = dayStack.addText(dayName);
        dayText.font = Font.systemFont(12);
        dayText.textOpacity = 0.7;
        dayText.centerAlignText();
        
        const iconText = dayStack.addText(getWeatherIcon(forecastDaily[i].icon_descriptor));
        iconText.font = Font.systemFont(22);
        iconText.centerAlignText();
        
        const maxText = dayStack.addText(`${forecastDaily[i].temp_max}°`);
        maxText.font = Font.semiboldSystemFont(15);
        maxText.centerAlignText();
        
        const minText = dayStack.addText(`${forecastDaily[i].temp_min}°`);
        minText.font = Font.systemFont(13);
        minText.textOpacity = 0.6;
        minText.centerAlignText();
        
        if (forecastDaily[i].rain && forecastDaily[i].rain.chance > 0) {
          const rainInfo = dayStack.addText(`${forecastDaily[i].rain.chance}%`);
          rainInfo.font = Font.systemFont(11);
          rainInfo.textColor = Color.blue();
          rainInfo.centerAlignText();
          
          if (forecastDaily[i].rain.amount && forecastDaily[i].rain.amount.max > 0) {
            const rainAmount = dayStack.addText(`${forecastDaily[i].rain.amount.max}mm`);
            rainAmount.font = Font.systemFont(9);
            rainAmount.textColor = Color.blue();
            rainAmount.textOpacity = 0.8;
            rainAmount.centerAlignText();
          }
        }
        
        if (i < 6) {
          forecastStack.addSpacer(3);
        }
      }
    }
    
    widget.addSpacer();
    
  } catch (err) {
    const errorText = widget.addText("Error: " + err.message);
    errorText.font = Font.systemFont(12);
    errorText.textColor = Color.red();
  }
  
  return widget;
}

// Create lock screen rectangular widget
async function createLockScreenRectWidget() {
  const widget = new ListWidget();
  
  try {
    Location.setAccuracyToThreeKilometers();
    const location = await Location.current();
    const lat = location.latitude;
    const lon = location.longitude;
    
    const geohash = await getGeoHashForPosition(lat, lon);
    const obs = await api.observations(geohash);
    const coolerOutput = calculateEvapCoolerOutput(obs.temp, obs.humidity);
    // const forecastHourly = await api.forecastHourly(geohash);
    const forecastDaily = await api.forecastDaily(geohash);
    
    if (!obs || !forecastDaily) {
      const errorText = widget.addText("No data");
      errorText.font = Font.systemFont(12);
      return widget;
    }
    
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

    // Max Temps
    widget.addSpacer(4);
    let maxTempsStack = widget.addStack();
    maxTempsStack.addSpacer(); // left spacer to center

    const maxTempTextToday = maxTempsStack.addText(`To: ${obs.max_temp.value}°`);
    maxTempTextToday.font = Font.systemFont(14);

    const maxTempTextTomorrow = maxTempsStack.addText(` Tm: ${forecastDaily[1].temp_max}°`);
    maxTempTextTomorrow.font = Font.systemFont(14);

    maxTempsStack.addSpacer(); // right spacer to center

    // // UV
    // let uvStack = widget.addStack();
    // uvStack.addSpacer(); // left spacer to center
    // const uvText = uvStack.addText(`☀️ UV ${forecastHourly[0].uv}`);
    // uvText.font = Font.systemFont(14);
    // uvStack.addSpacer(); // right spacer

    // // Sun
    // const sunriseTime = new Date(forecastDaily[0].astronomical.sunrise_time);
    // const sunsetTime = new Date(forecastDaily[0].astronomical.sunset_time);
    // const sunriseTime24 = sunriseTime.toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit', hour12: false });
    // const sunsetTime24 = sunsetTime.toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit', hour12: false });

    // widget.addSpacer(4);
    // let sunStack = widget.addStack();
    // sunStack.addSpacer(); // left spacer to center
    // const sunText = sunStack.addText(`↑ ${sunriseTime24} ↓ ${sunsetTime24}`);
    // sunText.font = Font.systemFont(14);
    // sunStack.addSpacer(); // right spacer

    // // Rain
    // const nextRain = getNextRainTime(forecastHourly, forecastDaily, 25);
    // widget.addSpacer(4);
    // let rainStack = widget.addStack();
    // const rainText = rainStack.addText(`🌧 ${nextRain}`);
    // rainText.font = Font.systemFont(14);

  } catch (err) {
    const errorText = widget.addText("Error: " + err.message);
    errorText.font = Font.systemFont(12);
  }
  
  return widget;
}

function calculateWetBulb(tempC, humidity) {
    const T = tempC;
    const RH = humidity;
    const Tw = T * Math.atan(0.151977 * Math.sqrt(RH + 8.313659)) +
           Math.atan(T + RH) - Math.atan(RH - 1.676331) +
           0.00391838 * Math.pow(RH, 1.5) * Math.atan(0.023101 * RH) -
           4.686035;
    return Tw;
}

function saturationVaporPressure(T) {
    // Tetens formula for saturation vapor pressure
    return 0.61078 * Math.exp((17.27 * T) / (T + 237.3));
}

function partialPressure(saturationPressure, RH) {
    // Convert RH (%) to vapor pressure
    return RH / 100 * saturationPressure;
}

function humidityRatio(partialPressure, barometricPressure) {
  return 0.622 * partialPressure / (barometricPressure - partialPressure);
}

function partialPressureFromHumidityRatio(humidityRatio, barometricPressure) {
  return barometricPressure * humidityRatio / (0.622 + humidityRatio);
}

function calculateEvapCoolerOutput(tempIn, humidityIn, efficiency = 0.90, barometricPressure = 101) {
    // Output temperature
    const wetBulbTemp = calculateWetBulb(tempIn, humidityIn);
    const outputTemp = tempIn - efficiency * (tempIn - wetBulbTemp);
    
    // Output humidity
    const saturationPressureIn = saturationVaporPressure(tempIn);
    const partialPressureIn = partialPressure(saturationPressureIn, humidityIn);
    const humidityRatioIn = humidityRatio(partialPressureIn, barometricPressure);
    
    const tempDrop = tempIn - outputTemp;
    const avgTemp = (tempIn + outputTemp) / 2;
    const latentHeat = 2501 - 2.361 * avgTemp;
    const cpAir = 1.006;
    const cpWater = 1.86;
    const moistureAdded = (cpAir * tempDrop) / (latentHeat + cpWater * outputTemp);
    const humidityRatioOut = humidityRatioIn + moistureAdded;

    // Convert back to relative humidity
    const partialPressureOut = partialPressureFromHumidityRatio(humidityRatioOut, barometricPressure);
    const saturationPressureOut = saturationVaporPressure(outputTemp);
    const humidityOut = Math.min((partialPressureOut / saturationPressureOut) * 100, 100);

    return {
        temp: Math.round(outputTemp * 10) / 10,
        humidity: Math.round(humidityOut)
    };
}

function getNextRainTime(hourlyData, dailyData, threshold = 25) {
  const optionsDay = { weekday: 'short', timeZone: 'Australia/Sydney' }; // e.g., "Sun"
  const optionsTime = { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Australia/Sydney' };

  // 1️⃣ Check hourly forecast first
  const nextHourlyRain = hourlyData.find(hour => hour.rain && hour.rain.chance >= threshold);
  if (nextHourlyRain) {
    const date = new Date(nextHourlyRain.time);
    const day = date.toLocaleDateString('en-AU', optionsDay);
    const time = date.toLocaleTimeString('en-AU', optionsTime);
    const mm = nextHourlyRain.rain.amount.max ?? nextHourlyRain.rain.amount.min ?? 0;
    return `${day} ${time} ${mm}mm`; // e.g., "Sun 16:00 (3 mm)"
  }

  // 2️⃣ Fallback to daily forecast
  const nextDailyRain = dailyData.find(day => day.rain && day.rain.chance >= threshold);
  if (nextDailyRain) {
    const date = new Date(nextDailyRain.date);
    const day = date.toLocaleDateString('en-AU', optionsDay);
    const mm = nextDailyRain.rain.amount.max ?? nextDailyRain.rain.amount.min ?? 0;
    return `${day} ${mm}`; // e.g., "Sun (5 mm)"
  }

  return 'none'; // no rain expected
}

const api = new WeatherApi();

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
  // Preview
  config.widgetFamily = 'small';
  const widget = await createHomeWidget();
  widget.presentSmall();
}

Script.complete();