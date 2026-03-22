/**
 * 차계부 앱 메인 로직
 *
 * 누계 업데이트 규칙:
 *  - 일 누계: 저장 시마다 업데이트 (dailyTrips 합산 표시)
 *  - 월 누계: 매일 자정에 당일 총거리를 반영 (자정 전까지는 오늘치 미포함)
 *  - 연 누계: 월말 자정에 당월 총거리를 반영
 */

(function () {
  let isExiting = false;

  const DRAFT_STORAGE_KEY = 'car_draft_trip';

  const SPEED_LOW_THRESHOLD_KMH = 5;
  const SPEED_LOW_AUTO_CLOSE_MS = 5 * 60 * 1000; // 5분

  const state = {
    vehicleId: null,
    vehicleFile: null,
    tripStartTime: null,
    currentYear: new Date().getFullYear(),
    currentMonth: new Date().getMonth() + 1,
    trips: [],
    gpsTracker: null,
    isSaved: false,
    lastHighSpeedTime: null, // 속도 > 5km/h였던 마지막 시각
  };

  /** 미저장 실시간 기록 localStorage에 저장 (강제 종료 시 복원용) */
  function persistDraft() {
    if (!state.vehicleId || !state.gpsTracker) return;
    const distKm = state.gpsTracker.getDistanceKm();
    if (distKm <= 0 && !state.tripStartTime) return;
    const st = state.gpsTracker.getState();
    const draft = {
      vehicleId: state.vehicleId,
      tripStartTime: state.tripStartTime,
      cumulativeM: st.cumulativeM,
      lastPos: st.lastPos,
      lastValidTime: st.lastValidTime,
      speedKmh: st.speedKmh,
      log: (st.log || []).slice(-500),
    };
    try {
      localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
    } catch (e) {}
  }

  /** 미저장 실시간 기록 localStorage에서 제거 */
  function clearDraft() {
    try {
      localStorage.removeItem(DRAFT_STORAGE_KEY);
    } catch (e) {}
  }

  /** 미저장 실시간 기록 조회 (해당 차량용) */
  function getDraft(vehicleId) {
    try {
      const raw = localStorage.getItem(DRAFT_STORAGE_KEY);
      if (!raw) return null;
      const d = JSON.parse(raw);
      return d && d.vehicleId === vehicleId ? d : null;
    } catch (e) {
      return null;
    }
  }

  function $(id) {
    return document.getElementById(id);
  }

  function formatNum(x) {
    if (x == null || isNaN(x)) return '0';
    return Number(x).toLocaleString('ko-KR');
  }

  function formatKm(x) {
    if (x == null || isNaN(x)) return '0.0';
    return Number(x).toLocaleString('ko-KR', {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    });
  }

  function formatDate(d) {
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${m}_${day}`;
  }

  function formatTime(d) {
    const h = String(d.getHours()).padStart(2, '0');
    const min = String(d.getMinutes()).padStart(2, '0');
    return `${h}:${min}`;
  }

  const WEEKDAY_KO = ['일', '월', '화', '수', '목', '금', '토'];
  function formatDayWithWeekday(d) {
    const day = d.getDate();
    const wd = WEEKDAY_KO[d.getDay()];
    return `${day}(${wd})`;
  }

  /** 운행기록 표시용: 항상 HH:MM */
  function displayTime(s) {
    if (s == null || s === '') return '-';
    let str = String(s).trim();
    if (!str) return '-';
    str = str.replace(/_/g, ':');
    if (/^\d{1,2}:\d{1,2}$/.test(str)) return str;
    if (/^\d{4}$/.test(str)) return str.slice(0, 2) + ':' + str.slice(2);
    return str;
  }

  function formatDuration(min) {
    if (min == null || min === '' || isNaN(Number(min))) return '-';
    const m = Number(min);
    const h = Math.floor(m / 60);
    const mm = m % 60;
    return `${h} h ${String(mm).padStart(2, '0')} m`;
  }

  function tripToRowKey(trip) {
    return trip.startDate + '_' + trip.startTime;
  }

  function refreshCurrentDate() {
    const now = new Date();
    state.currentYear = now.getFullYear();
    state.currentMonth = now.getMonth() + 1;
  }

  /** 연/월/일 누계 화면 갱신 */
  function renderCumulatives() {
    refreshCurrentDate();
    const now = new Date();
    const year = state.currentYear;
    const month = state.currentMonth;
    const day = now.getDate();

    $('annualLabel').textContent = String(year);
    $('monthlyLabel').textContent = String(month).padStart(2, '0');
    $('dailyLabel').textContent = formatDayWithWeekday(now);

    if (!state.vehicleId || !state.vehicleFile) {
      $('annualDistance').textContent = '0.0 km';
      $('monthlyDistance').textContent = '0.0 km';
      $('dailyDistance').textContent = '0.0 km';
      return;
    }

    $('annualDistance').textContent =
      formatKm(getAnnualCumulativeFromFile(state.vehicleFile, year)) + ' km';
    $('monthlyDistance').textContent =
      formatKm(getMonthlyCumulativeFromFile(state.vehicleFile, year, month)) + ' km';
    $('dailyDistance').textContent =
      formatKm(getDailyCumulativeFromFile(state.vehicleFile)) + ' km';
  }

  /** 운행기록 테이블: 오늘 날짜 기록만 최신순 표시 */
  function renderTripTable() {
    const tbody = $('tripTableBody');
    tbody.innerHTML = '';
    const list = state.trips.slice().sort((a, b) => {
      const da = new Date(a.endTimeRaw || a.startTimeRaw);
      const db = new Date(b.endTimeRaw || b.startTimeRaw);
      return db - da;
    });
    list.forEach((t) => {
      const tr = document.createElement('tr');
      const dist = t.distanceKm != null ? formatKm(t.distanceKm) + ' km' : '-';
      tr.innerHTML =
        `<td>${t.startDate}</td>` +
        `<td>${displayTime(t.startTime)}</td>` +
        `<td>${displayTime(t.endTime)}</td>` +
        `<td>${formatDuration(t.durationMin)}</td>` +
        `<td>${dist}</td>`;
      tbody.appendChild(tr);
    });
  }

  /** 이번 달 전체 트립 로드 및 화면 갱신 */
  function loadMonthTrips() {
    refreshCurrentDate();
    if (!state.vehicleFile) {
      state.trips = [];
    } else {
      state.trips = getMonthTripsFromDailyTrips(
        state.vehicleFile,
        state.currentYear,
        state.currentMonth
      );
    }
    renderTripTable();
    renderCumulatives();
  }

  function setVehicle(id) {
    state.vehicleId = id;
    $('vehicleNumber').value = id || '';
    state.vehicleFile = null;
    state.trips = [];

    if (!id) {
      if (state.gpsTracker) { state.gpsTracker.stop(); state.gpsTracker = null; }
      loadMonthTrips();
      updateGpsButton();
      return;
    }

    getVehicleFile(id).then((file) => {
      if (!file) {
        file = createEmptyFile(id);
        saveVehicleFile(file).then(() => {});
      }
      file.lastOpenedAt = Date.now();
      state.vehicleFile = file;
      saveVehicleFile(file).then(() => {
        loadMonthTrips();
        updateGpsButton();
      });
    }).catch(() => loadMonthTrips());
  }

  function buildCurrentTrip() {
    refreshCurrentDate();
    const distKm = state.gpsTracker ? state.gpsTracker.getDistanceKm() : 0;
    const log = state.gpsTracker ? state.gpsTracker.getLog() : [];
    const endTime = new Date();
    const startTime = state.tripStartTime ? new Date(state.tripStartTime) : endTime;
    return {
      startDate: formatDate(startTime),
      startTime: formatTime(startTime),
      endDate: formatDate(endTime),
      endTime: formatTime(endTime),
      startTimeRaw: startTime.getTime(),
      endTimeRaw: endTime.getTime(),
      durationMin: Math.round((endTime - startTime) / 60000),
      distanceKm: Math.round(distKm * 10) / 10,
      year: state.currentYear,
      month: state.currentMonth,
      gpsLog: log.length ? log : undefined,
    };
  }

  /**
   * 오늘 트립을 dailyTrips에 저장
   * 월/연 누계는 건드리지 않음 (자정 롤오버에서 처리)
   */
  function persistTrip(trip) {
    const tKey = todayKey();
    const file = Object.assign({}, state.vehicleFile);
    file.lastOpenedAt = Date.now();
    if (!file.dailyTrips) file.dailyTrips = {};
    let list = (file.dailyTrips[tKey] || []).slice();
    const rowKey = tripToRowKey(trip);
    list = list.filter((t) => tripToRowKey(t) !== rowKey);
    list.unshift(trip);
    file.dailyTrips = Object.assign({}, file.dailyTrips, { [tKey]: list });

    return saveVehicleFile(file).then(() => {
      state.vehicleFile = file;
      state.trips = getMonthTripsFromDailyTrips(file, state.currentYear, state.currentMonth);
      state.isSaved = true;
      renderTripTable();
      renderCumulatives();
    });
  }

  /** 저장 버튼: 일자별 기록으로 이동, 일 누계 업데이트, 실시간 기록 초기화 */
  function saveCurrentTrip() {
    if (!state.vehicleId || !state.vehicleFile) return;
    const trip = buildCurrentTrip();
    if (trip.distanceKm <= 0) {
      alert('운행 거리가 없습니다.');
      return;
    }
    persistTrip(trip).then(() => {
      clearDraft();
      if (state.gpsTracker) state.gpsTracker.resetTrip();
      state.tripStartTime = null;
      state.isSaved = true;
    }).catch(() => {});
  }

  /** 뒤로가기 시: 저장하지 않고 이탈 (실시간 기록은 localStorage에 유지) */
  function leaveWithoutSave() {
    if (state.gpsTracker) state.gpsTracker.stop();
    isExiting = true;
    history.back();
  }

  /** 자정 롤오버 실행 (일→월, 말일이면 월→연) */
  function doMidnightRollover() {
    if (!state.vehicleFile) return;
    const updated = performRollover(state.vehicleFile);
    if (updated === state.vehicleFile) return;
    saveVehicleFile(updated).then(() => {
      state.vehicleFile = updated;
      refreshCurrentDate();
      state.trips = getMonthTripsFromDailyTrips(updated, state.currentYear, state.currentMonth);
      renderTripTable();
      renderCumulatives();
    }).catch(() => {});
  }

  /** 다음 자정에 롤오버 예약 (앱 실행 중 자정 대응) */
  function scheduleMidnightRollover() {
    const now = new Date();
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const ms = nextMidnight - now + 1000; // 자정 후 1초 버퍼
    setTimeout(() => {
      doMidnightRollover();
      scheduleMidnightRollover();
    }, ms);
  }

  function isGpsRunning() {
    return state.gpsTracker && state.gpsTracker.intervalId != null;
  }

  function updateGpsButton() {
    const btn = $('btnGps');
    if (!btn) return;
    btn.textContent = isGpsRunning() ? 'GPS 종료' : 'GPS 시작';
  }

  function startGPS() {
    if (!navigator.geolocation) {
      alert('이 기기에서 GPS를 사용할 수 없습니다.');
      return;
    }
    state.isSaved = false;
    state.lastHighSpeedTime = Date.now(); // 5분 저속 시 자동종료용
    if (state.gpsTracker) state.gpsTracker.stop();
    const draft = getDraft(state.vehicleId);
    const initialState = draft ? {
      cumulativeM: draft.cumulativeM,
      lastPos: draft.lastPos,
      lastValidTime: draft.lastValidTime,
      speedKmh: draft.speedKmh,
      log: draft.log || [],
    } : null;
    if (draft) state.tripStartTime = draft.tripStartTime;
    state.gpsTracker = new GPSTracker({
      initialState,
      onUpdate: (data) => {
        const statusEl = $('gpsStatus');
        statusEl.textContent = 'GPS';
        statusEl.classList.toggle('receiving', !!data.receiving);
        $('speedDisplay').textContent = formatNum(data.speedKmh.toFixed(0)) + ' km/h';
        $('distanceDisplay').textContent = formatNum(data.distanceKm.toFixed(1)) + ' km';
        persistDraft();
      },
      onReceive: (data) => {
        if (data.skipped) return;
        if (data.firstAfterWarmup) state.tripStartTime = data.ts;
        const speedKmh = state.gpsTracker ? state.gpsTracker.getSpeedKmh() : 0;
        const now = Date.now();
        if (speedKmh > SPEED_LOW_THRESHOLD_KMH) {
          state.lastHighSpeedTime = now;
        } else if (state.lastHighSpeedTime && (now - state.lastHighSpeedTime >= SPEED_LOW_AUTO_CLOSE_MS)) {
          if (state.gpsTracker) state.gpsTracker.stop();
          if (state.vehicleId && state.vehicleFile) {
            const trip = buildCurrentTrip();
            if (trip.distanceKm > 0) {
              persistTrip(trip).then(() => {
                clearDraft();
                state.tripStartTime = null;
                state.isSaved = true;
                updateGpsButton();
                isExiting = true;
                history.back();
              }).catch(() => {
                persistDraft();
                isExiting = true;
                history.back();
              });
            } else {
              clearDraft();
              state.tripStartTime = null;
              updateGpsButton();
              isExiting = true;
              history.back();
            }
          } else {
            persistDraft();
            isExiting = true;
            history.back();
          }
        }
      },
      log: [],
    });
    state.gpsTracker.start();
    updateGpsButton();
  }

  function stopGPS() {
    if (state.gpsTracker) state.gpsTracker.stop();
    updateGpsButton();
  }

  /** 월별 누계 모달 표시 (1~12월, 미기록 달은 0.0 km) */
  function showMonthlyDetail() {
    if (!state.vehicleFile) return;
    refreshCurrentDate();
    const year = state.currentYear;
    $('monthlyDetailTitle').textContent = `${year}년 월별 누계`;
    const listEl = $('monthlyDetailList');
    listEl.innerHTML = '';
    for (let m = 1; m <= 12; m++) {
      const mm = String(m).padStart(2, '0');
      let total = getMonthlyCumulativeFromFile(state.vehicleFile, year, m);
      // 현재 월이면 오늘 트립 합산 포함 (가장 최신 합계 표시)
      if (m === state.currentMonth) {
        total = Math.round((total + getDailyCumulativeFromFile(state.vehicleFile)) * 10) / 10;
      }
      const li = document.createElement('li');
      li.className = 'monthly-detail-item';
      li.innerHTML =
        `<span class="monthly-detail-label">${mm}</span>` +
        `<span class="monthly-detail-value">${formatKm(total)} km</span>`;
      listEl.appendChild(li);
    }
    $('monthlyDetailModal').classList.remove('hidden');
  }

  function showVehicleList() {
    getVehicleIds().then((ids) => {
      const ul = $('vehicleList');
      ul.innerHTML = '';
      ids.forEach((id) => {
        const li = document.createElement('li');
        li.className = 'vehicle-list-item';
        const span = document.createElement('span');
        span.className = 'vehicle-id';
        span.textContent = id;
        const btnX = document.createElement('button');
        btnX.type = 'button';
        btnX.className = 'vehicle-delete-x';
        btnX.setAttribute('aria-label', '삭제');
        btnX.textContent = '×';
        btnX.addEventListener('click', (e) => {
          e.stopPropagation();
          if (!confirm(`차량 "${id}" 데이터를 모두 삭제할까요?`)) return;
          deleteVehicle(id).then(() => {
            if (state.vehicleId === id) setVehicle(null);
            showVehicleList();
          });
        });
        li.appendChild(span);
        li.appendChild(btnX);
        li.addEventListener('click', (e) => {
          if (e.target === btnX) return;
          setVehicle(id);
          $('vehicleListModal').classList.add('hidden');
        });
        ul.appendChild(li);
      });
      $('vehicleListModal').classList.remove('hidden');
    });
  }

  $('monthlyRow').addEventListener('click', showMonthlyDetail);

  $('btnCloseMonthlyModal').addEventListener('click', () => {
    $('monthlyDetailModal').classList.add('hidden');
  });

  $('btnRegister').addEventListener('click', () => {
    const id = String($('vehicleNumber').value).trim();
    if (!id) return;
    registerVehicle(id).then(() => setVehicle(id));
  });

  $('btnOpen').addEventListener('click', showVehicleList);

  $('btnCloseModal').addEventListener('click', () => {
    $('vehicleListModal').classList.add('hidden');
  });

  $('btnGps').addEventListener('click', () => {
    if (!state.vehicleId || !state.vehicleFile) {
      alert('차량을 먼저 등록하거나 열어주세요.');
      return;
    }
    if (isGpsRunning()) {
      stopGPS();
    } else {
      startGPS();
    }
  });

  $('btnSave').addEventListener('click', () => {
    saveCurrentTrip();
  });

  window.addEventListener('popstate', () => {
    if (isExiting) return;
    leaveWithoutSave();
  });

  history.pushState({ exitConfirm: true }, '', location.pathname || './');

  /** 앱 백그라운드 전환 시: 실시간 기록만 저장, GPS 계속 (운전 중 다른 앱 사용) */
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') persistDraft();
  });

  /** 앱 종료 시: GPS 중지 (탭 닫기, 최근 앱에서 제거 등) */
  window.addEventListener('pagehide', (event) => {
    if (!event.persisted && state.gpsTracker) state.gpsTracker.stop();
    persistDraft();
  });

  /** 앱 실행 시 최근 파일 자동 로딩 + 자정 롤오버 예약 */
  (function initApp() {
    openDB()
      .then(() => getRecentVehicleId())
      .then((recentId) => {
        if (recentId) return setVehicle(recentId);
        return getVehicleIds().then((ids) => {
          if (ids && ids.length > 0) setVehicle(ids[0]);
          else { loadMonthTrips(); updateGpsButton(); }
        });
      })
      .catch(() => { loadMonthTrips(); updateGpsButton(); });

    scheduleMidnightRollover();
  })();
})();
