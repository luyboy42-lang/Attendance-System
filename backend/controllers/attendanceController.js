const Attendance = require('../models/Attendance');
const User = require('../models/User');
const { database } = require('./firebase');
const crypto = require('crypto');

const geofenceRef = () => database().ref('settings/geofence');

const readGeofence = async () => {
  const snapshot = await geofenceRef().once('value');
  return snapshot.val();
};

const validateCoordinates = (body) => {
  const latitude = Number(body.latitude);
  const longitude = Number(body.longitude);
  const accuracy = Number(body.accuracy);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
      !Number.isFinite(accuracy) || accuracy < 0) return null;
  return { latitude, longitude, accuracy };
};

const distanceInMeters = (a, b) => {
  const radians = (degrees) => degrees * Math.PI / 180;
  const dLat = radians(b.latitude - a.latitude);
  const dLng = radians(b.longitude - a.longitude);
  const value = Math.sin(dLat / 2) ** 2 + Math.cos(radians(a.latitude)) * Math.cos(radians(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
};

const isInsidePolygon = (point, polygon) => {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i];
    const b = polygon[j];
    const crosses = ((a.longitude > point.longitude) !== (b.longitude > point.longitude)) &&
      (point.latitude < (b.latitude - a.latitude) * (point.longitude - a.longitude) / (b.longitude - a.longitude) + a.latitude);
    if (crosses) inside = !inside;
  }
  return inside;
};

const normalizePolygon = (polygon) => {
  if (Array.isArray(polygon)) return polygon;
  if (polygon && typeof polygon === 'object') {
    return Object.keys(polygon)
      .filter((key) => /^\d+$/.test(key))
      .sort((a, b) => Number(a) - Number(b))
      .map((key) => polygon[key]);
  }
  return null;
};

const verifyGeofence = async (body) => {
  const location = validateCoordinates(body);
  if (!location) return { error: 'Location is required. Enable device location and try again.' };
  const config = await readGeofence();
  const storedPolygon = normalizePolygon(config?.polygon);
  if (!config || (!storedPolygon &&
      (!Number.isFinite(Number(config.latitude)) || !Number.isFinite(Number(config.longitude)) || !Number.isFinite(Number(config.radius))))) {
    return { error: 'Attendance location has not been configured by an admin.' };
  }
  if (storedPolygon && storedPolygon.length >= 3) {
    const polygon = storedPolygon.map((point) => ({ latitude: Number(point.latitude), longitude: Number(point.longitude) }));
    if (location.accuracy > Number(config.radius || 500)) return { error: 'Location accuracy is too low. Please try again outdoors or with better GPS signal.' };
    if (!isInsidePolygon(location, polygon)) return { error: 'You are outside the allowed attendance boundary.' };
    return { location: { ...location, distance: 0, verifiedAt: new Date().toISOString() } };
  }
  const center = { latitude: Number(config.latitude), longitude: Number(config.longitude) };
  const distance = distanceInMeters(center, location);
  if (location.accuracy > Number(config.radius)) return { error: 'Location accuracy is too low. Please try again outdoors or with better GPS signal.' };
  if (distance > Number(config.radius)) return { error: `You are outside the allowed attendance area (${Math.round(distance)}m away; limit ${Number(config.radius)}m).` };
  return { location: { ...location, distance: Math.round(distance), verifiedAt: new Date().toISOString() } };
};

exports.getGeofence = async (_req, res) => {
  try {
    const config = await readGeofence();
    if (!config) return res.set('Cache-Control', 'no-store').json(null);
    return res.set('Cache-Control', 'no-store').json({
      ...config,
      polygon: normalizePolygon(config.polygon)
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

exports.saveGeofence = async (req, res) => {
  const latitude = Number(req.body.latitude);
  const longitude = Number(req.body.longitude);
  const radius = Number(req.body.radius);
  const polygon = req.body.polygon;
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
      !Number.isFinite(radius) || radius < 1 || radius > 50000) {
    return res.status(400).json({ message: 'Enter valid coordinates and a radius between 1 and 50000 meters.' });
  }
  if (polygon != null && (!Array.isArray(polygon) || polygon.length < 3 || polygon.length > 500 || polygon.some((point) =>
    !Number.isFinite(Number(point.latitude)) || Number(point.latitude) < -90 || Number(point.latitude) > 90 ||
    !Number.isFinite(Number(point.longitude)) || Number(point.longitude) < -180 || Number(point.longitude) > 180))) {
    return res.status(400).json({ message: 'A boundary must contain between 3 and 500 valid map points.' });
  }
  try {
    // Realtime Database can return numeric arrays as objects. Store the points
    // with explicit numeric keys and normalize on reads to preserve every vertex.
    const storedPoints = polygon ? Object.fromEntries(polygon.map((point, index) => [String(index), point])) : null;
    const config = { latitude, longitude, radius, ...(storedPoints ? { polygon: storedPoints } : {}), updatedAt: new Date().toISOString(), updatedBy: req.user.id };
    await geofenceRef().set(config);
    const persisted = await readGeofence();
    const persistedPolygon = normalizePolygon(persisted?.polygon);
    if (polygon && (!persistedPolygon || persistedPolygon.length !== polygon.length)) {
      return res.status(500).json({ message: 'The boundary was not fully confirmed in storage. Please retry.' });
    }
    return res.json({ ...persisted, polygon: persistedPolygon });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

const getBangkokDate = (date) => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit'
}).format(date);

const getBangkokTime = (date) => date.toLocaleTimeString('en-US', { timeZone: 'Asia/Bangkok' });

const signDailyQrDate = (date) => crypto
  .createHmac('sha256', process.env.QR_SECRET || process.env.JWT_SECRET)
  .update(`attendance-daily-qr:${date}`)
  .digest('hex');

const isValidDailyQrCode = (qrCode, today) => {
  if (!process.env.QR_SECRET && !process.env.JWT_SECRET) return false;
  const match = typeof qrCode === 'string'
    ? qrCode.match(/^ATTENDANCE-KEY-(\d{4}-\d{2}-\d{2})-([a-f0-9]{64})$/)
    : null;
  if (!match || match[1] !== today) return false;
  const expected = Buffer.from(signDailyQrDate(today), 'hex');
  const supplied = Buffer.from(match[2], 'hex');
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
};

exports.getDailyQRCode = async (_req, res) => {
  const date = getBangkokDate(new Date());
  if (!process.env.QR_SECRET && !process.env.JWT_SECRET) {
    return res.status(500).json({ message: 'QR signing secret is not configured.' });
  }
  return res.set('Cache-Control', 'no-store').json({
    date,
    qrCode: `ATTENDANCE-KEY-${date}-${signDailyQrDate(date)}`
  });
};

exports.checkIn = async (req, res) => {
  try {
    const now = new Date();
    const date = getBangkokDate(now);
    if (!isValidDailyQrCode(req.body.qrCode, date)) {
      return res.status(400).json({ message: 'This QR code is invalid or expired. Please scan today\'s QR code.' });
    }
    const verification = await verifyGeofence(req.body);
    if (verification.error) return res.status(403).json({ message: verification.error });
    const userId = req.user.id;
    const attendance = await Attendance.createForUserAndDate(userId, date, {
      user: userId,
      date,
      checkInTime: getBangkokTime(now),
      checkOutTime: null,
      status: 'Present',
      location: {
        latitude: verification.location.latitude,
        longitude: verification.location.longitude
      },
      checkInLocation: verification.location,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString()
    });

    if (!attendance) return res.status(400).json({ message: 'You have already checked in today.' });
    return res.status(201).json(attendance);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

exports.checkOut = async (req, res) => {
  try {
    const now = new Date();
    const date = getBangkokDate(now);
    if (!isValidDailyQrCode(req.body.qrCode, date)) {
      return res.status(400).json({ message: 'This QR code is invalid or expired. Please scan today\'s QR code.' });
    }
    const verification = await verifyGeofence(req.body);
    if (verification.error) return res.status(403).json({ message: verification.error });
    const attendance = await Attendance.findForUserAndDate(req.user.id, date);
    if (!attendance) return res.status(404).json({ message: 'No check-in record found for today.' });
    if (attendance.checkOutTime) return res.status(400).json({ message: 'You have already checked out today.' });
    const updated = await Attendance.update(attendance._id, {
      checkOutTime: getBangkokTime(now),
      checkOutLocation: verification.location
    });
    return res.json(updated);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

exports.getAttendanceHistory = async (req, res) => {
  try {
    const history = await Attendance.findForUser(req.user.id);
    return res.status(200).json(history);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

exports.getTodayAttendance = async (req, res) => {
  try {
    const today = getBangkokDate(new Date());
    const [records, users] = await Promise.all([Attendance.findForDate(today), User.findAll()]);
    const currentUser = users.find((user) => String(user._id) === String(req.user.id));
    const usersById = new Map(users.map((user) => [String(user._id), user]));
    const usersByUserId = new Map(users.filter((user) => user.userId).map((user) => [String(user.userId), user]));
    const logs = records.filter((record) => req.user.role === 'admin'
      || String(record.user || '') === String(req.user.id)
      || Boolean(currentUser?.userId && String(record.userId || '') === String(currentUser.userId))).map((record) => {
      const recordUser = String(record.user || '');
      const user = usersById.get(recordUser) || usersByUserId.get(String(record.userId || recordUser)) || {};
      return {
        ...record,
        fullName: user.name || user.fullName || 'Unknown user',
        userId: user.userId || record.userId || recordUser,
        role: user.role || 'employee'
      };
    });
    return res.set('Cache-Control', 'no-store').json(logs);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

exports.getMonthlyAttendance = async (req, res) => {
  const month = String(req.query.month || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    return res.status(400).json({ message: 'Month must use YYYY-MM format.' });
  }
  try {
    const [records, users] = await Promise.all([Attendance.findForMonth(month), User.findAll()]);
    const usersById = new Map(users.map((user) => [String(user._id), user]));
    const usersByUserId = new Map(users.filter((user) => user.userId).map((user) => [String(user.userId), user]));
    const logs = records.map((record) => {
      const recordUser = String(record.user || '');
      const user = usersById.get(recordUser) || usersByUserId.get(String(record.userId || recordUser)) || {};
      return {
        ...record,
        fullName: user.name || user.fullName || 'Unknown user',
        userId: user.userId || record.userId || recordUser
      };
    });
    return res.set('Cache-Control', 'no-store').json(logs);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

const countWeekdays = (startDate, endDate) => {
  let count = 0;
  const cursor = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  while (cursor <= end) {
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) count += 1;
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return count;
};

const minutesAfterMidnight = (value) => {
  const match = String(value || '').match(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i);
  if (!match) return null;
  let hour = Number(match[1]);
  if (match[4]) hour = (hour % 12) + (match[4].toUpperCase() === 'PM' ? 12 : 0);
  return hour * 60 + Number(match[2]) + Number(match[3] || 0) / 60;
};

exports.getAttendanceAnalytics = async (req, res) => {
  const period = String(req.query.period || 'month');
  const value = String(req.query.value || '');
  const valid = period === 'month' ? /^\d{4}-(0[1-9]|1[0-2])$/.test(value)
    : period === 'year' ? /^\d{4}$/.test(value) : false;
  if (!valid) return res.status(400).json({ message: 'Choose a valid month or year.' });
  try {
    const isAdmin = req.user.role === 'admin';
    const [users, records] = await Promise.all([
      isAdmin ? User.findAll() : User.findById(req.user.id).then((user) => user ? [user] : []),
      period === 'month' ? Attendance.findForMonth(value) : Attendance.findForYear(value)
    ]);
    const usersByIdentity = new Map();
    users.filter((user) => isAdmin ? user.role !== 'admin' : String(user._id) === String(req.user.id))
      .forEach((user) => {
        const identity = String(user.userId || user._id);
        if (!usersByIdentity.has(identity)) usersByIdentity.set(identity, { ...user, attendanceIds: [] });
        const groupedUser = usersByIdentity.get(identity);
        [user._id, user.userId].filter(Boolean).forEach((id) => {
          if (!groupedUser.attendanceIds.includes(String(id))) groupedUser.attendanceIds.push(String(id));
        });
      });
    const analyticsUsers = [...usersByIdentity.values()];
    const today = getBangkokDate(new Date());
    const rangeStart = period === 'month' ? `${value}-01` : `${value}-01-01`;
    let rangeEnd = `${value}-12-31`;
    if (period === 'month') {
      const monthEnd = new Date(`${value}-01T00:00:00Z`);
      monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1, 0);
      rangeEnd = monthEnd.toISOString().slice(0, 10);
    }
    const throughToday = rangeEnd > today ? today : rangeEnd;
    let expectedWorkdays = throughToday < rangeStart ? 0 : countWeekdays(rangeStart, throughToday);
    // Do not count today's still-open workday as an absence.
    if (throughToday === today) {
      const localTime = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
      }).format(new Date());
      const [hour, minute] = localTime.split(':').map(Number);
      const todayWeekday = new Date(`${today}T00:00:00Z`).getUTCDay();
      if (hour * 60 + minute < 18 * 60 && todayWeekday !== 0 && todayWeekday !== 6) {
        expectedWorkdays = Math.max(0, expectedWorkdays - 1);
      }
    }
    const logsByUser = new Map();
    records.filter((record) => record.date <= throughToday).forEach((record) => {
      const key = String(record.user || '');
      if (!logsByUser.has(key)) logsByUser.set(key, []);
      logsByUser.get(key).push(record);
    });
    const results = analyticsUsers.map((user) => {
      const logs = user.attendanceIds.flatMap((id) => logsByUser.get(id) || []);
      const createdDate = user.createdAt && !Number.isNaN(new Date(user.createdAt).getTime())
        ? getBangkokDate(new Date(user.createdAt)) : rangeStart;
      const userPeriodStart = createdDate > rangeStart ? createdDate : rangeStart;
      let userExpectedWorkdays = throughToday < userPeriodStart ? 0 : countWeekdays(userPeriodStart, throughToday);
      if (throughToday === today && userPeriodStart <= today) {
        const localTime = new Intl.DateTimeFormat('en-GB', {
          timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
        }).format(new Date());
        const [hour, minute] = localTime.split(':').map(Number);
        const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
        if (hour * 60 + minute < 18 * 60 && weekday !== 0 && weekday !== 6) {
          userExpectedWorkdays = Math.max(0, userExpectedWorkdays - 1);
        }
      }
      let present = 0;
      let late = 0;
      let countedWeekdayScans = 0;
      const seenDates = new Set();
      logs.forEach((record) => {
        if (seenDates.has(record.date)) return;
        const checkIn = minutesAfterMidnight(record.checkInTime);
        if (checkIn === null) return;
        seenDates.add(record.date);
        if (checkIn > 8 * 60) late += 1;
        else present += 1;
        const day = new Date(`${record.date}T00:00:00Z`).getUTCDay();
        if (day !== 0 && day !== 6) countedWeekdayScans += 1;
      });
      return {
        userId: user.userId || user._id,
        fullName: user.name || user.fullName || 'Unknown user',
        present,
        absent: Math.max(0, userExpectedWorkdays - countedWeekdayScans),
        late,
        totalScans: present + late
      };
    }).sort((a, b) => a.fullName.localeCompare(b.fullName));
    const totals = results.reduce((sum, item) => ({
      present: sum.present + item.present,
      absent: sum.absent + item.absent,
      late: sum.late + item.late
    }), { present: 0, absent: 0, late: 0 });
    return res.set('Cache-Control', 'no-store').json({ period, value, expectedWorkdays, totals, users: results });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};
