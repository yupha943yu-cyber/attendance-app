/**
 * WorkCheck Backend Server v4.2
 * Target Location: Chonburi Vocational College, 388 หมู่ 5 Ban Suan, Chon Buri District, Chon Buri 20000
 * Features:
 *  - Strict Geo-Fence Validation on Login & Check-In
 *  - Spatio-Temporal AI Telemetry & Risk Scoring Engine
 *  - Auto-Roster Sync by Department & Class/Level
 *  - Automatic Absent Marking When Class Period Ends
 *  - Full REST API for Student, Parent & Teacher Portals
 */

const express = require('express');
const path = require('path');
const fs = require('fs');
const { createClient } = require('@supabase/supabase-js');

const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envPath);
}

const app = express();
const PORT = Number(process.env.PORT || 10000);

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim();
const SUPABASE_KEY = (process.env.SUPABASE_KEY || '').trim();
const TEACHER_PASSWORD = (process.env.TEACHER_PASSWORD || '1234').trim();

const DEFAULT_GEO_CONFIG = Object.freeze({
  id: 'default',
  zone_name: (
    process.env.GEO_ZONE_NAME ||
    'Chonburi Vocational College, 388 หมู่ 5 Ban Suan, Chon Buri District, Chon Buri 20000'
  ).trim(),
  latitude: Number(process.env.GEO_LAT || 13.3616),
  longitude: Number(process.env.GEO_LNG || 100.9852),
  radius_meters: Number(process.env.GEO_RADIUS_METERS || 7000),
  max_accuracy_meters: Number(process.env.GEO_MAX_ACCURACY_METERS || 100),
  enforce_login: process.env.GEO_ENFORCE_LOGIN !== 'false',
  enforce_checkin: process.env.GEO_ENFORCE_CHECKIN !== 'false',
  ai_anomaly_threshold: Number(process.env.AI_ANOMALY_THRESHOLD || 50),
});

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

app.use(express.json({ limit: '18mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------------------------------------------------------------------------
// Time, Text & Math Helpers
// ---------------------------------------------------------------------------

function getNowBangkok() {
  const now = new Date();
  const bkk = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Bangkok' }));
  const yyyy = bkk.getFullYear();
  const mm = String(bkk.getMonth() + 1).padStart(2, '0');
  const dd = String(bkk.getDate()).padStart(2, '0');
  const hh = String(bkk.getHours()).padStart(2, '0');
  const min = String(bkk.getMinutes()).padStart(2, '0');
  const ss = String(bkk.getSeconds()).padStart(2, '0');
  return {
    date: `${yyyy}-${mm}-${dd}`,
    time: `${hh}:${min}`,
    timestamp: `${yyyy}-${mm}-${dd} ${hh}:${min}:${ss}`,
  };
}

function toMinutes(timeStr) {
  if (!timeStr) return null;
  const parts = String(timeStr).trim().split(':');
  if (parts.length < 2) return null;
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * 60 + m;
}

function normalizeText(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function toFiniteNumber(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function formatDistanceText(meters) {
  if (meters === null || meters === undefined || !Number.isFinite(Number(meters))) {
    return 'ไม่ทราบระยะ';
  }
  const m = Number(meters);
  if (m >= 1000) return `${(m / 1000).toFixed(2)} กม. (${m} ม.)`;
  return `${m} ม.`;
}

function matchesSubjectLevel(student, subject) {
  const subDept = normalizeText(subject?.department);
  const subClass = normalizeText(subject?.class_name);
  const stuDept = normalizeText(student?.department);
  const stuClass = normalizeText(student?.class_name);

  if (!subDept && !subClass) return false;

  const deptMatch =
    !subDept || Boolean(stuDept && (stuDept.includes(subDept) || subDept.includes(stuDept)));
  const classMatch =
    !subClass || Boolean(stuClass && (stuClass.includes(subClass) || subClass.includes(stuClass)));

  return Boolean(deptMatch && classMatch);
}

/**
 * Haversine distance formula in meters
 */
function calculateDistanceMeters(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const earthRadiusM = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const sinHalfLat = Math.sin(dLat / 2);
  const sinHalfLon = Math.sin(dLon / 2);
  const h =
    sinHalfLat * sinHalfLat +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * sinHalfLon * sinHalfLon;
  const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  return Math.round(earthRadiusM * c * 10) / 10;
}

// ---------------------------------------------------------------------------
// Geo-Fence Loader & Enforcer
// ---------------------------------------------------------------------------

async function getGeoFenceConfig() {
  try {
    const { data, error } = await supabase
      .from('geo_fence_settings')
      .select('*')
      .eq('id', 'default')
      .single();

    if (!error && data) {
      const lat = toFiniteNumber(data.latitude);
      const lng = toFiniteNumber(data.longitude);
      const rad = toFiniteNumber(data.radius_meters);
      if (lat !== null && lng !== null && rad !== null) {
        return {
          id: 'default',
          zone_name: String(data.zone_name || DEFAULT_GEO_CONFIG.zone_name).trim(),
          latitude: lat,
          longitude: lng,
          radius_meters: rad,
          max_accuracy_meters: toFiniteNumber(data.max_accuracy_meters) ?? DEFAULT_GEO_CONFIG.max_accuracy_meters,
          enforce_login: Boolean(data.enforce_login),
          enforce_checkin: Boolean(data.enforce_checkin),
          ai_anomaly_threshold: toFiniteNumber(data.ai_anomaly_threshold) ?? DEFAULT_GEO_CONFIG.ai_anomaly_threshold,
          updated_at: data.updated_at || null,
        };
      }
    }
  } catch (err) {
    console.warn('Fallback to default geo-fence config:', err.message);
  }
  return { ...DEFAULT_GEO_CONFIG };
}

function validateGeoFence(latInput, lngInput, accuracyInput, config, enforce, radiusOverride = null) {
  const lat = toFiniteNumber(latInput);
  const lng = toFiniteNumber(lngInput);
  const acc = toFiniteNumber(accuracyInput);
  const activeRadius =
    radiusOverride !== null && toFiniteNumber(radiusOverride) !== null
      ? toFiniteNumber(radiusOverride)
      : Number(config.radius_meters);

  const distanceMeters =
    lat !== null && lng !== null
      ? calculateDistanceMeters(lat, lng, Number(config.latitude), Number(config.longitude))
      : null;

  if (!enforce) {
    return {
      allowed: true,
      distanceMeters,
      accuracyMeters: acc,
      activeRadius,
      config,
      reason: 'geo_enforcement_disabled',
    };
  }

  if (lat === null || lng === null) {
    return {
      allowed: false,
      distanceMeters: null,
      accuracyMeters: acc,
      activeRadius,
      config,
      reason: 'missing_coordinates',
      error: `ต้องเปิดใช้งาน GPS และอนุญาตตำแหน่งที่ตั้งภายในระยะที่กำหนด (${formatDistanceText(activeRadius)}) ของ "${config.zone_name}" จึงจะเข้าใช้งานได้`,
    };
  }

  if (distanceMeters > activeRadius) {
    return {
      allowed: false,
      distanceMeters,
      accuracyMeters: acc,
      activeRadius,
      config,
      reason: 'outside_radius',
      error: `อยู่นอกพื้นที่ล็อกพิกัดของ ${config.zone_name} (ห่าง ${formatDistanceText(distanceMeters)} จากจุดศูนย์กลาง เกณฑ์ที่กำหนด ${formatDistanceText(activeRadius)}) จึงไม่สามารถเข้าใช้งานได้`,
    };
  }

  return {
    allowed: true,
    distanceMeters,
    accuracyMeters: acc,
    activeRadius,
    config,
    reason: 'inside_radius',
  };
}

// ---------------------------------------------------------------------------
// AI Telemetry & Audit Logger
// ---------------------------------------------------------------------------

async function writeAuditLog({ eventType, studentId = '', subjectId = '', distanceM = null, radiusM = null, riskScore = 0, detail = '' }) {
  try {
    const row = {
      id: `AUD_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      event_type: eventType,
      student_id: String(studentId || '').trim(),
      subject_id: String(subjectId || '').trim(),
      distance_m: distanceM !== null && Number.isFinite(Number(distanceM)) ? Number(distanceM) : null,
      radius_m: radiusM !== null && Number.isFinite(Number(radiusM)) ? Number(radiusM) : null,
      risk_score: Math.max(0, Math.min(100, Math.round(Number(riskScore || 0)))),
      detail: String(detail || '').slice(0, 500),
    };
    await supabase.from('ai_audit_logs').insert([row]);
  } catch (_) {}
}

function evaluateAiTelemetry({
  distanceMeters,
  accuracyMeters,
  radiusMeters,
  status,
  subject,
  timeStr,
  recentRecords = [],
}) {
  let score = 0;
  const factors = [];
  const limitRadius = Number(radiusMeters || 7000);

  if (distanceMeters === null || distanceMeters === undefined) {
    score += 35;
    factors.push('ไม่พบระยะห่างพิกัด GPS');
  } else if (distanceMeters > limitRadius) {
    score += 55;
    factors.push(`เกินระยะที่กำหนด (${formatDistanceText(distanceMeters)})`);
  } else if (distanceMeters > Math.max(10, limitRadius * 0.8)) {
    score += 18;
    factors.push(`ใกล้ขอบเขตพื้นที่ (${formatDistanceText(distanceMeters)})`);
  } else {
    factors.push(`อยู่ในโซน (${formatDistanceText(distanceMeters)})`);
  }

  if (accuracyMeters !== null && accuracyMeters !== undefined && Number(accuracyMeters) > 120) {
    score += 15;
    factors.push(`ความคลาดเคลื่อน GPS ±${Math.round(Number(accuracyMeters))} ม.`);
  }

  if (status === 'มาสาย') {
    score += 22;
    factors.push('สถานะมาสาย');
  } else if (status === 'ขาดเรียน') {
    score += 45;
    factors.push('สถานะขาดเรียน');
  } else if (status === 'ลาป่วย' || status === 'ลากิจ') {
    score += 8;
    factors.push(`สถานะ${status}`);
  }

  if (subject && subject.start_time && timeStr) {
    const nowMin = toMinutes(timeStr);
    const startMin = toMinutes(subject.start_time);
    if (nowMin !== null && startMin !== null && nowMin < startMin - 30) {
      score += 15;
      factors.push('เช็คชื่อก่อนเริ่มคาบนานผิดปกติ');
    }
  }

  const abnormalHistory = recentRecords.filter(
    (r) => r.status === 'ขาดเรียน' || r.status === 'มาสาย' || Number(r.ai_risk_score || 0) >= 50
  ).length;

  if (abnormalHistory >= 3) {
    score += 20;
    factors.push(`ประวัติความเสี่ยงสะสม ${abnormalHistory} รายการ`);
  }

  score = Math.max(0, Math.min(100, score));
  const confidence = Math.max(0.6, Math.min(0.99, Number((0.99 - score * 0.0025).toFixed(2))));

  let label = 'ปกติ';
  if (score >= 60) label = 'ความเสี่ยงสูง';
  else if (score >= 28) label = 'ควรติดตาม';

  return {
    ai_risk_score: score,
    ai_risk_label: label,
    ai_confidence: confidence,
    ai_note: factors.join(' • '),
  };
}

// ---------------------------------------------------------------------------
// Automatic Absent Marking When Class Period Ends
// ---------------------------------------------------------------------------

async function syncAbsentIfPastEndTime(subjectId, targetDate) {
  if (!subjectId || !targetDate) return;

  const { data: subject, error: subErr } = await supabase
    .from('subjects')
    .select('*')
    .eq('id', subjectId)
    .single();

  if (subErr || !subject) return;

  const geoCfg = await getGeoFenceConfig();
  const nowBkk = getNowBangkok();
  const nowMin = toMinutes(nowBkk.time);
  const endMin = toMinutes(subject.end_time);

  const isPastEnd =
    targetDate < nowBkk.date ||
    (targetDate === nowBkk.date && nowMin !== null && endMin !== null && nowMin > endMin);

  if (!isPastEnd) return;

  const { data: roster } = await supabase
    .from('class_roster')
    .select('*')
    .eq('subject_id', subjectId);

  if (!roster || roster.length === 0) return;

  const { data: existing } = await supabase
    .from('attendance_records')
    .select('student_id')
    .eq('subject_id', subjectId)
    .eq('date', targetDate);

  const existingSet = new Set((existing || []).map((r) => String(r.student_id)));

  const missingRows = roster
    .filter((s) => !existingSet.has(String(s.student_id)))
    .map((s) => {
      const ai = evaluateAiTelemetry({
        distanceMeters: null,
        accuracyMeters: null,
        radiusMeters: subject.radius_override_m ?? geoCfg.radius_meters,
        status: 'ขาดเรียน',
        subject,
        timeStr: subject.end_time,
      });

      return {
        id: `ABS_${subjectId}_${targetDate}_${s.student_id}`,
        subject_id: subjectId,
        subject_name: `${subject.subject_code} ${subject.subject_name}`.trim(),
        student_id: String(s.student_id).trim(),
        full_name: String(s.full_name).trim(),
        department: String(s.department || subject.department || '').trim(),
        class_name: String(s.class_name || subject.class_name || '').trim(),
        date: targetDate,
        time: subject.end_time,
        photo: '',
        latitude: null,
        longitude: null,
        distance_m: null,
        accuracy_m: null,
        geo_zone_name: geoCfg.zone_name,
        ...ai,
        status: 'ขาดเรียน',
        updated_at: new Date().toISOString(),
      };
    });

  if (missingRows.length > 0) {
    await supabase.from('attendance_records').upsert(missingRows, { onConflict: 'id' });
  }
}

// ---------------------------------------------------------------------------
// API Endpoints
// ---------------------------------------------------------------------------

app.get('/api/health', async (req, res) => {
  const geoCfg = await getGeoFenceConfig();
  res.json({
    ok: true,
    service: 'WorkCheck Smart Campus API',
    location: geoCfg.zone_name,
    radius_meters: geoCfg.radius_meters,
    now_bangkok: getNowBangkok(),
  });
});

app.get('/api/geo-fence', async (req, res) => {
  const cfg = await getGeoFenceConfig();
  res.json(cfg);
});

app.put('/api/geo-fence', async (req, res) => {
  const password = String(req.body?.password || '').trim();
  if (password !== TEACHER_PASSWORD) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }

  const zoneName = String(req.body?.zone_name || DEFAULT_GEO_CONFIG.zone_name).trim();
  const latitude = toFiniteNumber(req.body?.latitude);
  const longitude = toFiniteNumber(req.body?.longitude);
  const radiusMeters = toFiniteNumber(req.body?.radius_meters);
  const maxAccuracyMeters = toFiniteNumber(req.body?.max_accuracy_meters) ?? DEFAULT_GEO_CONFIG.max_accuracy_meters;
  const aiAnomalyThreshold = toFiniteNumber(req.body?.ai_anomaly_threshold) ?? DEFAULT_GEO_CONFIG.ai_anomaly_threshold;
  const enforceLogin = Boolean(req.body?.enforce_login);
  const enforceCheckin = Boolean(req.body?.enforce_checkin);

  if (latitude === null || longitude === null || radiusMeters === null || radiusMeters < 1) {
    return res.status(400).json({ error: 'กรุณาระบุละติจูด ลองจิจูด และรัศมีที่ถูกต้อง' });
  }

  const row = {
    id: 'default',
    zone_name: zoneName,
    latitude,
    longitude,
    radius_meters: radiusMeters,
    max_accuracy_meters: maxAccuracyMeters,
    enforce_login: enforceLogin,
    enforce_checkin: enforceCheckin,
    ai_anomaly_threshold: aiAnomalyThreshold,
    updated_at: new Date().toISOString(),
  };

  const { data, error } = await supabase
    .from('geo_fence_settings')
    .upsert([row], { onConflict: 'id' })
    .select();

  if (error) return res.status(500).json({ error: error.message });

  await writeAuditLog({
    eventType: 'GEO_FENCE_UPDATED',
    distanceM: 0,
    radiusM: radiusMeters,
    riskScore: 0,
    detail: `อัปเดตจุดล็อกพิกัด "${zoneName}" (${latitude}, ${longitude}) เกณฑ์ ${formatDistanceText(radiusMeters)}`,
  });

  res.json({ success: true, config: data?.[0] || row });
});

app.post('/api/student/login', async (req, res) => {
  const studentId = String(req.body?.student_id || '').trim();
  const fullName = String(req.body?.full_name || '').trim();
  const department = String(req.body?.department || '').trim();
  const className = String(req.body?.class_name || '').trim();
  const lat = req.body?.latitude;
  const lng = req.body?.longitude;
  const acc = req.body?.accuracy_m;
  const deviceFingerprint = String(req.body?.device_fingerprint || '').trim();

  if (!studentId || !fullName || !className) {
    return res.status(400).json({ error: 'กรุณากรอก รหัสนักเรียน ชื่อ-นามสกุล และห้องเรียน/ระดับชั้น' });
  }

  const geoCfg = await getGeoFenceConfig();
  const geoCheck = validateGeoFence(lat, lng, acc, geoCfg, geoCfg.enforce_login, geoCfg.radius_meters);

  if (!geoCheck.allowed) {
    await writeAuditLog({
      eventType: 'LOGIN_BLOCKED_GEOFENCE',
      studentId,
      distanceM: geoCheck.distanceMeters,
      radiusM: geoCheck.activeRadius,
      riskScore: 75,
      detail: `${fullName} (${department} ${className}) พยายามล็อกอินนอกพื้นที่ (${formatDistanceText(geoCheck.distanceMeters)} / เกณฑ์ ${formatDistanceText(geoCheck.activeRadius)})`,
    });

    return res.status(403).json({
      error: geoCheck.error,
      distance_m: geoCheck.distanceMeters,
      radius_m: geoCheck.activeRadius,
      zone_name: geoCfg.zone_name,
    });
  }

  const { data: prevStudent } = await supabase
    .from('students_directory')
    .select('login_count, ai_trust_score')
    .eq('student_id', studentId)
    .single();

  const nextLoginCount = Number(prevStudent?.login_count || 0) + 1;
  const trustScore =
    geoCheck.distanceMeters !== null && geoCheck.distanceMeters <= geoCheck.activeRadius ? 98 : 85;

  const studentRow = {
    student_id: studentId,
    full_name: fullName,
    department,
    class_name: className,
    login_count: nextLoginCount,
    last_login_at: new Date().toISOString(),
    last_latitude: toFiniteNumber(lat),
    last_longitude: toFiniteNumber(lng),
    last_distance_m: geoCheck.distanceMeters,
    last_accuracy_m: toFiniteNumber(acc),
    device_fingerprint: deviceFingerprint,
    ai_trust_score: trustScore,
  };

  const { data: savedStudent, error } = await supabase
    .from('students_directory')
    .upsert([studentRow], { onConflict: 'student_id' })
    .select();

  if (error) return res.status(500).json({ error: error.message });

  const { data: subjects } = await supabase.from('subjects').select('*');
  const matchedSubjects = (subjects || []).filter((sub) => matchesSubjectLevel(studentRow, sub));

  if (matchedSubjects.length > 0) {
    const rosterInserts = matchedSubjects.map((sub) => ({
      id: `${sub.id}_${studentId}`,
      subject_id: sub.id,
      student_id: studentId,
      full_name: fullName,
      department: department || sub.department || '',
      class_name: className || sub.class_name || '',
      source_type: 'auto_login',
    }));
    await supabase.from('class_roster').upsert(rosterInserts, { onConflict: 'subject_id,student_id' });
  }

  await writeAuditLog({
    eventType: 'STUDENT_LOGIN_SUCCESS',
    studentId,
    distanceM: geoCheck.distanceMeters,
    radiusM: geoCheck.activeRadius,
    riskScore: 100 - trustScore,
    detail: `${fullName} ล็อกอินสำเร็จ (ระยะ ${formatDistanceText(geoCheck.distanceMeters)}) จับคู่ ${matchedSubjects.length} รายวิชา`,
  });

  res.json({
    success: true,
    student: savedStudent?.[0] || studentRow,
    matchedSubjectsCount: matchedSubjects.length,
    distance_m: geoCheck.distanceMeters,
    radius_m: geoCheck.activeRadius,
    zone_name: geoCfg.zone_name,
  });
});

app.get('/api/students', async (req, res) => {
  const { department, class_name } = req.query;
  let query = supabase.from('students_directory').select('*').order('student_id', { ascending: true });
  if (department) query = query.eq('department', String(department).trim());
  if (class_name) query = query.eq('class_name', String(class_name).trim());

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json(data || []);
});

app.get('/api/subjects', async (req, res) => {
  const { class_name, department } = req.query;
  let query = supabase.from('subjects').select('*').order('created_at', { ascending: false });
  if (class_name) query = query.eq('class_name', String(class_name).trim());
  if (department) query = query.eq('department', String(department).trim());

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json(data || []);
});

app.post('/api/subjects', async (req, res) => {
  const {
    password,
    subject_code,
    subject_name,
    department,
    class_name,
    day_of_week,
    start_time,
    end_time,
    grace_minutes,
    radius_override_m,
  } = req.body || {};

  if (String(password || '').trim() !== TEACHER_PASSWORD) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }
  if (!subject_code || !subject_name) {
    return res.status(400).json({ error: 'กรุณากรอกรหัสวิชาและชื่อรายวิชา' });
  }

  const row = {
    id: `SUB_${Date.now()}`,
    subject_code: String(subject_code).trim(),
    subject_name: String(subject_name).trim(),
    department: String(department || '').trim(),
    class_name: String(class_name || '').trim(),
    day_of_week: String(day_of_week || '').trim(),
    start_time: String(start_time || '08:30').trim(),
    end_time: String(end_time || '10:30').trim(),
    grace_minutes: toFiniteNumber(grace_minutes) ?? 15,
    radius_override_m: toFiniteNumber(radius_override_m),
  };

  const { data, error } = await supabase.from('subjects').insert([row]).select();
  if (error) return res.status(500).json({ error: error.message });

  const createdSubject = data[0];
  const { data: allStudents } = await supabase.from('students_directory').select('*');
  const matchedStudents = (allStudents || []).filter((stu) => matchesSubjectLevel(stu, createdSubject));

  if (matchedStudents.length > 0) {
    const rosterRows = matchedStudents.map((stu) => ({
      id: `${createdSubject.id}_${stu.student_id}`,
      subject_id: createdSubject.id,
      student_id: stu.student_id,
      full_name: stu.full_name,
      department: stu.department || createdSubject.department || '',
      class_name: stu.class_name || createdSubject.class_name || '',
      source_type: 'auto_subject',
    }));
    await supabase.from('class_roster').upsert(rosterRows, { onConflict: 'subject_id,student_id' });
  }

  res.json({
    ...createdSubject,
    autoRosterCount: matchedStudents.length,
  });
});

app.delete('/api/subjects/:id', async (req, res) => {
  const password = String(req.body?.password || req.headers['x-teacher-password'] || '').trim();
  if (password !== TEACHER_PASSWORD) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }

  const subjectId = req.params.id;
  await supabase.from('class_roster').delete().eq('subject_id', subjectId);
  await supabase.from('attendance_records').delete().eq('subject_id', subjectId);
  const { error } = await supabase.from('subjects').delete().eq('id', subjectId);

  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
});

app.get('/api/roster/:subjectId', async (req, res) => {
  const { class_name, department } = req.query;
  let query = supabase
    .from('class_roster')
    .select('*')
    .eq('subject_id', req.params.subjectId)
    .order('student_id', { ascending: true });

  if (class_name) query = query.eq('class_name', String(class_name).trim());
  if (department) query = query.eq('department', String(department).trim());

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json(data || []);
});

app.post('/api/roster/upload', async (req, res) => {
  const { password, subject_id, students, default_class_name, default_department } = req.body || {};
  if (String(password || '').trim() !== TEACHER_PASSWORD) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }
  if (!subject_id || !Array.isArray(students) || students.length === 0) {
    return res.status(400).json({ error: 'กรุณาเลือกรายวิชาและระบุรายชื่ออย่างน้อย 1 คน' });
  }

  const seenIds = new Set();
  const validRows = [];
  let skippedCount = 0;

  for (const s of students) {
    const sid = String(s.student_id || '').trim();
    const fname = String(s.full_name || '').trim();
    const dept = String(s.department || default_department || '').trim();
    const cname = String(s.class_name || default_class_name || '').trim();

    if (!sid || !fname || seenIds.has(sid)) {
      skippedCount += 1;
      continue;
    }
    seenIds.add(sid);
    validRows.push({
      id: `${subject_id}_${sid}`,
      subject_id,
      student_id: sid,
      full_name: fname,
      department: dept,
      class_name: cname,
      source_type: 'manual_import',
    });
  }

  if (validRows.length === 0) {
    return res.status(400).json({ error: 'ไม่พบรายชื่อที่ถูกต้อง' });
  }

  const { data, error } = await supabase
    .from('class_roster')
    .upsert(validRows, { onConflict: 'subject_id,student_id' })
    .select();

  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true, count: validRows.length, skipped: skippedCount, roster: data || validRows });
});

app.delete('/api/roster/:id', async (req, res) => {
  const password = String(req.body?.password || req.headers['x-teacher-password'] || '').trim();
  if (password !== TEACHER_PASSWORD) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }

  const { error } = await supabase.from('class_roster').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
});

app.delete('/api/roster/subject/:subjectId', async (req, res) => {
  const password = String(req.body?.password || req.headers['x-teacher-password'] || '').trim();
  if (password !== TEACHER_PASSWORD) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }

  const { error } = await supabase.from('class_roster').delete().eq('subject_id', req.params.subjectId);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
});

app.post('/api/attendance', async (req, res) => {
  const body = req.body || {};
  const nowBkk = getNowBangkok();
  const geoCfg = await getGeoFenceConfig();

  let subjectObj = null;
  let subjectName = String(body.subject_name || '').trim();
  if (body.subject_id) {
    const { data: subject } = await supabase
      .from('subjects')
      .select('*')
      .eq('id', body.subject_id)
      .single();
    if (subject) {
      subjectObj = subject;
      if (!subjectName) subjectName = `${subject.subject_code} ${subject.subject_name}`.trim();
    }
  }

  const radiusLimit = subjectObj?.radius_override_m ?? geoCfg.radius_meters;
  const geoCheck = validateGeoFence(
    body.latitude,
    body.longitude,
    body.accuracy_m,
    geoCfg,
    geoCfg.enforce_checkin,
    radiusLimit
  );

  if (!geoCheck.allowed) {
    await writeAuditLog({
      eventType: 'CHECKIN_BLOCKED_GEOFENCE',
      studentId: body.student_id,
      subjectId: body.subject_id || '',
      distanceM: geoCheck.distanceMeters,
      radiusM: geoCheck.activeRadius,
      riskScore: 80,
      detail: `${body.full_name || ''} พยายามเช็คชื่อนอกพื้นที่ (${formatDistanceText(geoCheck.distanceMeters)} / เกณฑ์ ${formatDistanceText(geoCheck.activeRadius)})`,
    });

    return res.status(403).json({
      error: geoCheck.error,
      distance_m: geoCheck.distanceMeters,
      radius_m: geoCheck.activeRadius,
      zone_name: geoCfg.zone_name,
    });
  }

  let status = String(body.status || 'มาเรียน').trim();
  const timeUsed = String(body.time || nowBkk.time).trim();

  if (subjectObj) {
    const nowMin = toMinutes(timeUsed);
    const startMin = toMinutes(subjectObj.start_time);
    const endMin = toMinutes(subjectObj.end_time);
    const graceMin = toFiniteNumber(subjectObj.grace_minutes) ?? 15;

    if (endMin !== null && nowMin !== null && nowMin > endMin) {
      return res.status(400).json({ error: 'หมดเวลาเช็คชื่อสำหรับคาบเรียนนี้แล้ว' });
    }
    if (!body.status && startMin !== null && nowMin !== null && nowMin > startMin + graceMin) {
      status = 'มาสาย';
    }
  }

  const studentId = String(body.student_id || '').trim();
  const fullName = String(body.full_name || '').trim();
  const photo = String(body.photo || '').trim();

  if (!studentId || !fullName || !photo) {
    return res.status(400).json({ error: 'กรุณากรอกข้อมูลและถ่ายภาพยืนยันตัวตนให้ครบถ้วน' });
  }

  const { data: recentRows } = await supabase
    .from('attendance_records')
    .select('status, ai_risk_score')
    .eq('student_id', studentId)
    .limit(20);

  const ai = evaluateAiTelemetry({
    distanceMeters: geoCheck.distanceMeters,
    accuracyMeters: geoCheck.accuracyMeters,
    radiusMeters: geoCheck.activeRadius,
    status,
    subject: subjectObj,
    timeStr: timeUsed,
    recentRecords: recentRows || [],
  });

  const record = {
    id: body.id || `ATT_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    subject_id: body.subject_id || null,
    subject_name: subjectName,
    student_id: studentId,
    full_name: fullName,
    department: String(body.department || '').trim(),
    class_name: String(body.class_name || '').trim(),
    date: String(body.date || nowBkk.date).trim(),
    time: timeUsed,
    photo,
    latitude: toFiniteNumber(body.latitude),
    longitude: toFiniteNumber(body.longitude),
    distance_m: geoCheck.distanceMeters,
    accuracy_m: geoCheck.accuracyMeters,
    geo_zone_name: geoCfg.zone_name,
    ...ai,
    status,
    updated_at: new Date().toISOString(),
  };

  const { data, error } = await supabase.from('attendance_records').insert([record]).select();
  if (error) {
    console.error('Check-in insert error:', error);
    return res.status(500).json({ error: error.message });
  }

  await writeAuditLog({
    eventType: 'CHECKIN_RECORDED',
    studentId,
    subjectId: body.subject_id || '',
    distanceM: geoCheck.distanceMeters,
    radiusM: geoCheck.activeRadius,
    riskScore: ai.ai_risk_score,
    detail: `${fullName} เช็คชื่อสถานะ "${status}" (ระยะ ${formatDistanceText(geoCheck.distanceMeters)}, AI Risk ${ai.ai_risk_score})`,
  });

  res.json({ success: true, data: data[0] });
});

app.get('/api/attendance', async (req, res) => {
  const { subject_id, class_name, department, date, student_id } = req.query;
  const checkDate = date || getNowBangkok().date;

  if (subject_id) {
    await syncAbsentIfPastEndTime(subject_id, checkDate);
  } else if (!student_id) {
    const { data: subjects } = await supabase.from('subjects').select('id');
    for (const s of subjects || []) {
      await syncAbsentIfPastEndTime(s.id, checkDate);
    }
  }

  let query = supabase
    .from('attendance_records')
    .select('*')
    .order('date', { ascending: false })
    .order('time', { ascending: false });

  if (subject_id) query = query.eq('subject_id', subject_id);
  if (class_name) query = query.eq('class_name', String(class_name).trim());
  if (department) query = query.eq('department', String(department).trim());
  if (date) query = query.eq('date', date);
  if (student_id) query = query.eq('student_id', String(student_id).trim());

  const { data, error } = await query;
  if (error) {
    console.error('Attendance query error:', error);
    return res.status(500).json({ error: error.message });
  }

  res.json(data || []);
});

app.patch('/api/attendance/:id/status', async (req, res) => {
  const { password, status } = req.body || {};
  if (String(password || '').trim() !== TEACHER_PASSWORD) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }

  const { data: existing } = await supabase
    .from('attendance_records')
    .select('*')
    .eq('id', req.params.id)
    .single();

  const geoCfg = await getGeoFenceConfig();
  const ai = evaluateAiTelemetry({
    distanceMeters: existing?.distance_m ?? null,
    accuracyMeters: existing?.accuracy_m ?? null,
    radiusMeters: geoCfg.radius_meters,
    status,
    timeStr: existing?.time,
  });

  const { data, error } = await supabase
    .from('attendance_records')
    .update({ status, ...ai, updated_at: new Date().toISOString() })
    .eq('id', req.params.id)
    .select();

  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true, data: data[0] });
});

app.get('/api/ai/telemetry', async (req, res) => {
  const password = String(req.query?.password || req.headers['x-teacher-password'] || '').trim();
  if (password !== TEACHER_PASSWORD) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }

  const { data: logs, error } = await supabase
    .from('ai_audit_logs')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(50);

  if (error) return res.status(500).json({ error: error.message });
  res.json(logs || []);
});

app.listen(PORT, () => {
  console.log(
    `WorkCheck v4.2 running on port ${PORT} | Target: ${DEFAULT_GEO_CONFIG.zone_name}`
  );
});