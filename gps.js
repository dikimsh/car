/**
 * GPS 기반 운행 거리 계산
 * - 20초 간격 수집, Haversine, 정확도 100m 이상 포인트 무시
 * - 직선거리 vs 실제 경로 보정 계수 1.15 적용 (10~20% 짧게 나오는 문제 보정)
 *
 * [거리 측정 지연 원인]
 * 1. 첫 GPS 수신: getCurrentPosition 첫 fix 5~30초 소요 (실내/콜드 스타트 더 김)
 * 2. 정확도 100m 초과 시 해당 포인트 무시 → 추가 지연
 */

const GPS_ACCURACY_THRESHOLD_M = 100;
const GPS_INTERVAL_MS = 20 * 1000; // 20초: 배터리 절약, GPS 드리프트 완화
const PATH_CORRECTION_FACTOR = 1.15; // 직선거리 vs 실제 주행 경로 보정 (10~20% 차이)

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

/**
 * Haversine: 두 위경도 간 거리 (미터)
 */
function haversineM(lat1, lng1, lat2, lng2) {
  const R = 6371000; // 지구 반경 m
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/**
 * GPS 트래커: 20초마다 위치 수집, 앱 실행 즉시 거리 누적
 */
class GPSTracker {
  constructor(options = {}) {
    this.onUpdate = options.onUpdate || (() => {}); // { receiving, speedKmh, distanceKm }
    this.onReceive = options.onReceive || (() => {}); // 매 수신 시
    this.watchId = null;
    this.intervalId = null;
    this.lastPos = null;
    this.lastValidTime = 0;
    this.cumulativeM = 0;
    this.speedKmh = 0;
    this.receiving = false;
    this.warmupDone = false;
    this.log = options.log ? options.log : []; // 선택: lat, lng, timestamp
    this._initialState = options.initialState || null;
  }

  /** 현재 상태 반환 (localStorage 저장용) */
  getState() {
    return {
      cumulativeM: this.cumulativeM,
      lastPos: this.lastPos,
      lastValidTime: this.lastValidTime,
      speedKmh: this.speedKmh,
      log: (this.log || []).slice(),
    };
  }

  start() {
    if (!navigator.geolocation) {
      this.onUpdate({ receiving: false, speedKmh: 0, distanceKm: 0 });
      return;
    }
    const init = this._initialState;
    if (init) {
      this.cumulativeM = init.cumulativeM || 0;
      this.lastPos = init.lastPos || null;
      this.lastValidTime = init.lastValidTime || 0;
      this.speedKmh = init.speedKmh || 0;
      this.log = (init.log || []).slice();
      this.warmupDone = true;
      this._warmupFirstEmitted = true;
      this._initialState = null;
    } else {
      this.cumulativeM = 0;
      this.lastPos = null;
      this.warmupDone = true;
      this._warmupFirstEmitted = false;
      this.log = [];
    }

    const tick = () => {
      this.receiving = false;
      navigator.geolocation.getCurrentPosition(
        (pos) => this._onPosition(pos),
        () => {
          this.receiving = false;
          this.onUpdate({
            receiving: false,
            speedKmh: this.speedKmh,
            distanceKm: this.cumulativeM / 1000,
          });
        },
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
      );
    };

    tick();
    this.intervalId = setInterval(tick, GPS_INTERVAL_MS);
  }

  _onPosition(pos) {
    this.receiving = true;
    const lat = pos.coords.latitude;
    const lng = pos.coords.longitude;
    const acc = pos.coords.accuracy;
    const ts = pos.timestamp || Date.now();

    if (acc > GPS_ACCURACY_THRESHOLD_M) {
      this.onUpdate({
        receiving: true,
        speedKmh: this.speedKmh,
        distanceKm: this.cumulativeM / 1000,
      });
      this.onReceive({ lat, lng, ts, accuracy: acc, skipped: true });
      return;
    }

    if (this.log) {
      this.log.push({ lat, lng, timestamp: ts });
    }

    const firstAfterWarmup = this.warmupDone && !this._warmupFirstEmitted;
    if (firstAfterWarmup) this._warmupFirstEmitted = true;

    let distM = 0;
    if (this.lastPos && this.warmupDone) {
      distM = haversineM(
        this.lastPos.lat,
        this.lastPos.lng,
        lat,
        lng
      );
      if (distM > 0) this.cumulativeM += distM * PATH_CORRECTION_FACTOR;
      const dtSec = (ts - this.lastValidTime) / 1000;
      if (dtSec > 0) {
        this.speedKmh = (distM / 1000) / (dtSec / 3600);
        if (this.speedKmh < 0 || this.speedKmh > 300) this.speedKmh = 0;
      }
    }

    this.lastPos = { lat, lng };
    this.lastValidTime = ts;

    this.onUpdate({
      receiving: true,
      speedKmh: this.speedKmh,
      distanceKm: this.cumulativeM / 1000,
    });
    this.onReceive({
      lat,
      lng,
      ts,
      accuracy: acc,
      skipped: false,
      firstAfterWarmup,
      distM,
    });
  }

  stop() {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    if (this.watchId != null) {
      navigator.geolocation.clearWatch(this.watchId);
      this.watchId = null;
    }
    this.receiving = false;
  }

  getDistanceKm() {
    return this.cumulativeM / 1000;
  }

  getSpeedKmh() {
    return this.speedKmh;
  }

  getLog() {
    return this.log || [];
  }

  resetTrip() {
    this.cumulativeM = 0;
    this.speedKmh = 0;
    this.lastPos = null;
    this.log = [];
  }
}
