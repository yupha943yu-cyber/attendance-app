const express = require('express');
const path = require('path');
const fs = require('fs');
const { createClient } = require('@supabase/supabase-js');

const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envPath);
}

const app = express();
const PORT = process.env.PORT || 10000;

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim();
const SUPABASE_KEY = (process.env.SUPABASE_KEY || '').trim();
const TEACHER_PASSWORD = (process.env.TEACHER_PASSWORD || '1234').trim();

// ค่าเริ่มต้นล็อกพิกัด: วิทยาลัยอาชีวศึกษาชลบุรี
const DEFAULT_GEO = {
  id: 'default',
  zone_name: (process.env.GEO_ZONE_NAME || 'วิทยาลัยอาชีวศึกษาชลบุรี').trim(),
  latitude: Number(process.env.GEO_LAT || 13.3611),
  longitude: Number(process.env.GEO_LNG || 100.9847),
  radius_meters: Number(process.env.GEO_RADIUS_METERS || 150),
  enforce_login: process.env.GEO_ENFORCE_LOGIN !== 'false',
  enforce_checkin: process.env.GEO_ENFORCE_CHECKIN !== 'false',
};

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function getNowBangkok() {
  const now = new Date();
  const bkk = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Bangkok' }));
  const yyyy = bkk.getFullYear();
  const mm = String(bkk.getMonth() + 1).padStart(2, '0');
  const dd = String(bkk.getDate()).padStart(2, '0');
  const hh = String(bkk.getHours()).padStart(2, '0');
  const min = String(bkk.getMinutes()).padStart(2, '0');
  return {
    date: `${yyyy}-${mm}-${dd}`,
    time: `${hh}:${min}`,
  };
}

function toMinutes(timeStr) {
  if (!timeStr) return null;
  const parts = String(timeStr).split(':');
  if (parts.length < 2) return null;
  return Number(parts[0]) * 60 + Number(parts[1]);
}

function normalizeText(val) {
  return String(val || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function matchesSubjectLevel(student, subject) {
  const subDept = normalizeText(subject.department);
  const subClass = normalizeText(subject.class_name);
  const stuDept = normalizeText(student.department);
  const stuClass = normalizeText(student.class_name);

  const deptMatch = !subDept || (stuDept && (stuDept.includes(subDept) || subDept.includes(stuDept)));
  const classMatch = !subClass || (stuClass && (stuClass.includes(subClass) || subClass.includes(stuClass)));

  if (!subDept && !subClass) return false;
  return Boolean(deptMatch && classMatch);
}

// Haversine Distance (meters)
function calculateDistanceMeters(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}

// AI Telemetry & Risk Evaluator (ทำงานจริงแบบ Deterministic + Heuristic Scoring)
function evaluateAiTelemetry({ distanceMeters, accuracyMeters, status, subject, timeStr, recentRecords = [] }) {
  let score = 0;
  const reasons = [];

  if (distanceMeters === null || distanceMeters === undefined) {
    score += 35;
    reasons.push('ไม่มีข้อมูลระยะห่าง GPS');
  } else if (distanceMeters > 120) {
    score += 30;
    reasons.push(`อยู่ห่างจุดศูนย์กลาง ${distanceMeters} ม.`);
  } else if (distanceMeters > 60) {
    score += 12;
    reasons.push(`ระยะห่างปานกลาง (${distanceMeters} ม.)`);
  }

  if (Number.isFinite(Number(accuracyMeters)) && Number(accuracyMeters) > 100) {
    score += 18;
    reasons.push(`สัญญาณ GPS คลาดเคลื่อน ±${Math.round(Number(accuracyMeters))} ม.`);
  }

  if (status === 'มาสาย') {
    score += 20;
    reasons.push('เช็คชื่อสายเกินเกณฑ์');
  } else if (status === 'ขาดเรียน') {
    score += 40;
    reasons.push('ไม่พบการเช็คชื่อในคาบ');
  }

  if (subject && subject.start_time && timeStr) {
    const nowMin = toMinutes(timeStr);
    const startMin = toMinutes(subject.start_time);
    if (nowMin !== null && startMin !== null && nowMin < startMin - 25) {
      score += 15;
      reasons.push('เช็คชื่อก่อนเริ่มคาบนานผิดปกติ');
    }
  }

  const lateOrAbsentCount = recentRecords.filter((r) => r.status === 'มาสาย' || r.status === 'ขาดเรียน').length;
  if (lateOrAbsentCount >= 3) {
    score += 20;
    reasons.push(`มีประวัติสาย/ขาดสะสม ${lateOrAbsentCount} ครั้ง`);
  }

  score = Math.max(0, Math.min(100, score));
  let label = 'ปกติ';
  if (score >= 60) label = 'ความเสี่ยงสูง';
  else if (score >= 30) label = 'ควรติดตาม';

  return {
    ai_risk_score: score,
    ai_risk_label: label,
    ai_note: reasons.length > 0 ? reasons.join(' • ') : 'ยืนยันตัวตนในพื้นที่และเวลาปกติ',
  };
}

async function getGeoFenceConfig() {
  try {
    const { data, error } = await supabase
      .from('geo_fence_settings')
      .select('*')
      .eq('id', 'default')
      .single();
    if (!error && data && Number.isFinite(Number(data.latitude)) && Number.isFinite(Number(data.longitude))) {
      return {
        id: 'default',
        zone_name: data.zone_name || DEFAULT_GEO.zone_name,
        latitude: Number(data.latitude),
        longitude: Number(data.longitude),
        radius_meters: Number(data.radius_meters || DEFAULT_GEO.radius_meters),
        enforce_login: Boolean(data.enforce_login),
        enforce_checkin: Boolean(data.enforce_checkin),
      };
    }
  } catch (_) {}
  return { ...DEFAULT_GEO };
}

function validateGeoFence(lat, lng, config, enforce) {
  if (!enforce) {
    const hasCoords = Number.isFinite(Number(lat)) && Number.isFinite(Number(lng));
    const distanceMeters = hasCoords
      ? calculateDistanceMeters(Number(lat), Number(lng), config.latitude, config.longitude)
      : null;
    return { allowed: true, distanceMeters, config };
  }
  const numLat = Number(lat);
  const numLng = Number(lng);
  if (!Number.isFinite(numLat) || !Number.isFinite(numLng)) {
    return {
      allowed: false,
      distanceMeters: null,
      config,
      error: `ต้องเปิดใช้งาน GPS และอนุญาตตำแหน่งที่ตั้งในพื้นที่ "${config.zone_name}" ก่อนเข้าใช้งาน`,
    };
  }
  const distanceMeters = calculateDistanceMeters(numLat, numLng, config.latitude, config.longitude);
  if (distanceMeters > config.radius_meters) {
    return {
      allowed: false,
      distanceMeters,
      config,
      error: `อยู่นอกพื้นที่ล็อกพิกัดของ ${config.zone_name} (ระยะห่าง ${distanceMeters} เมตร เกินรัศมีที่กำหนด ${config.radius_meters} เมตร) จึงไม่สามารถล็อกอินได้`,
    };
  }
  return { allowed: true, distanceMeters, config };
}

async function syncAbsentIfPastEndTime(subjectId, targetDate) {
  if (!subjectId || !targetDate) return;

  const { data: subject, error: subErr } = await supabase
    .from('subjects')
    .select('*')
    .eq('id', subjectId)
    .single();

  if (subErr || !subject) return;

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
        ...ai,
        status: 'ขาดเรียน',
      };
    });

  if (missingRows.length > 0) {
    await supabase.from('attendance_records').upsert(missingRows, { onConflict: 'id' });
  }
}

// ดึงการตั้งค่า Geo-Fence
app.get('/api/geo-fence', async (req, res) => {
  const cfg = await getGeoFenceConfig();
  res.json(cfg);
});

// อัปเดตการตั้งค่า Geo-Fence (อาจารย์)
app.put('/api/geo-fence', async (req, res) => {
  const password = String(req.body?.password || '').trim();
  if (password !== TEACHER_PASSWORD) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }

  const zoneName = String(req.body?.zone_name || DEFAULT_GEO.zone_name).trim();
  const latitude = Number(req.body?.latitude);
  const longitude = Number(req.body?.longitude);
  const radiusMeters = Number(req.body?.radius_meters);
  const enforceLogin = Boolean(req.body?.enforce_login);
  const enforceCheckin = Boolean(req.body?.enforce_checkin);

  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || !Number.isFinite(radiusMeters) || radiusMeters < 10) {
    return res.status(400).json({ error: 'กรุณาระบุละติจูด ลองจิจูด และรัศมี (อย่างน้อย 10 เมตร) ให้ถูกต้อง' });
  }

  const row = {
    id: 'default',
    zone_name: zoneName,
    latitude,
    longitude,
    radius_meters: radiusMeters,
    enforce_login: enforceLogin,
    enforce_checkin: enforceCheckin,
    updated_at: new Date().toISOString(),
  };

  const { data, error } = await supabase
    .from('geo_fence_settings')
    .upsert([row], { onConflict: 'id' })
    .select();

  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true, config: data?.[0] || row });
});

// นักเรียนล็อกอินด้วย รหัสนักเรียน ชื่อ แผนก ห้อง + ตรวจสอบล็อกพิกัด
app.post('/api/student/login', async (req, res) => {
  const studentId = String(req.body?.student_id || '').trim();
  const fullName = String(req.body?.full_name || '').trim();
  const department = String(req.body?.department || '').trim();
  const className = String(req.body?.class_name || '').trim();
  const lat = req.body?.latitude;
  const lng = req.body?.longitude;
  const acc = req.body?.accuracy_m;

  if (!studentId || !fullName || !className) {
    return res.status(400).json({ error: 'กรุณากรอก รหัสนักเรียน ชื่อ-นามสกุล และห้องเรียน/ระดับชั้น' });
  }

  const geoCfg = await getGeoFenceConfig();
  const geoCheck = validateGeoFence(lat, lng, geoCfg, geoCfg.enforce_login);
  if (!geoCheck.allowed) {
    return res.status(403).json({
      error: geoCheck.error,
      distance_m: geoCheck.distanceMeters,
      radius_m: geoCfg.radius_meters,
      zone_name: geoCfg.zone_name,
    });
  }

  const studentRow = {
    student_id: studentId,
    full_name: fullName,
    department,
    class_name: className,
    last_login_at: new Date().toISOString(),
    last_latitude: Number.isFinite(Number(lat)) ? Number(lat) : null,
    last_longitude: Number.isFinite(Number(lng)) ? Number(lng) : null,
    last_distance_m: geoCheck.distanceMeters,
    last_accuracy_m: Number.isFinite(Number(acc)) ? Number(acc) : null,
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
    }));
    await supabase.from('class_roster').upsert(rosterInserts, { onConflict: 'subject_id,student_id' });
  }

  res.json({
    success: true,
    student: savedStudent?.[0] || studentRow,
    matchedSubjectsCount: matchedSubjects.length,
    distance_m: geoCheck.distanceMeters,
    zone_name: geoCfg.zone_name,
  });
});

// ดึงรายชื่อนักเรียนทั้งหมดที่ล็อกอิน/ลงทะเบียนไว้
app.get('/api/students', async (req, res) => {
  const { department, class_name } = req.query;
  let query = supabase.from('students_directory').select('*').order('student_id', { ascending: true });
  if (department) query = query.eq('department', String(department).trim());
  if (class_name) query = query.eq('class_name', String(class_name).trim());

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json(data || []);
});

// รายวิชาทั้งหมด
app.get('/api/subjects', async (req, res) => {
  const { class_name, department } = req.query;
  let query = supabase.from('subjects').select('*').order('created_at', { ascending: false });
  if (class_name) query = query.eq('class_name', String(class_name).trim());
  if (department) query = query.eq('department', String(department).trim());

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json(data || []);
});

// สร้างรายวิชาใหม่ และดึงรายชื่อนักเรียนตามแผนก/ระดับ/ห้องเรียนที่อาจารย์เลือกเข้ามาให้ทันที
app.post('/api/subjects', async (req, res) => {
  const { password, subject_code, subject_name, department, class_name, day_of_week, start_time, end_time } = req.body;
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
    }));
    await supabase.from('class_roster').upsert(rosterRows, { onConflict: 'subject_id,student_id' });
  }

  res.json({
    ...createdSubject,
    autoRosterCount: matchedStudents.length,
  });
});

// ลบรายวิชาออก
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

// ดึงรายชื่อตามวิชา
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

// อัปโหลดรายชื่อนักเรียนเฉพาะวิชา (เสริม)
app.post('/api/roster/upload', async (req, res) => {
  const { password, subject_id, students, default_class_name, default_department } = req.body;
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

// ลบรายชื่อนักเรียนรายคน
app.delete('/api/roster/:id', async (req, res) => {
  const password = String(req.body?.password || req.headers['x-teacher-password'] || '').trim();
  if (password !== TEACHER_PASSWORD) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }

  const { error } = await supabase.from('class_roster').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
});

// ล้างรายชื่อทั้งหมดของวิชานั้น
app.delete('/api/roster/subject/:subjectId', async (req, res) => {
  const password = String(req.body?.password || req.headers['x-teacher-password'] || '').trim();
  if (password !== TEACHER_PASSWORD) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }

  const { error } = await supabase.from('class_roster').delete().eq('subject_id', req.params.subjectId);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
});

// นักเรียนบันทึกการเช็คชื่อ + ตรวจสอบล็อกพิกัด + ประเมิน AI Telemetry
app.post('/api/attendance', async (req, res) => {
  const body = req.body || {};
  const nowBkk = getNowBangkok();

  const geoCfg = await getGeoFenceConfig();
  const geoCheck = validateGeoFence(body.latitude, body.longitude, geoCfg, geoCfg.enforce_checkin);
  if (!geoCheck.allowed) {
    return res.status(403).json({
      error: geoCheck.error,
      distance_m: geoCheck.distanceMeters,
      radius_m: geoCfg.radius_meters,
      zone_name: geoCfg.zone_name,
    });
  }

  let subjectName = body.subject_name || '';
  let status = body.status || 'มาเรียน';
  let subjectObj = null;

  if (body.subject_id) {
    const { data: subject } = await supabase
      .from('subjects')
      .select('*')
      .eq('id', body.subject_id)
      .single();

    if (subject) {
      subjectObj = subject;
      if (!subjectName) subjectName = `${subject.subject_code} ${subject.subject_name}`.trim();
      const nowMin = toMinutes(body.time || nowBkk.time);
      const startMin = toMinutes(subject.start_time);
      const endMin = toMinutes(subject.end_time);

      if (endMin !== null && nowMin !== null && nowMin > endMin) {
        return res.status(400).json({ error: 'หมดเวลาเช็คชื่อสำหรับคาบเรียนนี้แล้ว' });
      }
      if (!body.status && startMin !== null && nowMin !== null && nowMin > startMin + 15) {
        status = 'มาสาย';
      }
    }
  }

  const studentId = String(body.student_id || '').trim();
  const { data: recentRows } = await supabase
    .from('attendance_records')
    .select('status')
    .eq('student_id', studentId)
    .limit(15);

  const timeUsed = body.time || nowBkk.time;
  const ai = evaluateAiTelemetry({
    distanceMeters: geoCheck.distanceMeters,
    accuracyMeters: body.accuracy_m,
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
    full_name: String(body.full_name || '').trim(),
    department: String(body.department || '').trim(),
    class_name: String(body.class_name || '').trim(),
    date: body.date || nowBkk.date,
    time: timeUsed,
    photo: body.photo || '',
    latitude: Number.isFinite(Number(body.latitude)) ? Number(body.latitude) : null,
    longitude: Number.isFinite(Number(body.longitude)) ? Number(body.longitude) : null,
    distance_m: geoCheck.distanceMeters,
    accuracy_m: Number.isFinite(Number(body.accuracy_m)) ? Number(body.accuracy_m) : null,
    ...ai,
    status,
  };

  if (!record.student_id || !record.full_name || !record.photo) {
    return res.status(400).json({ error: 'กรุณากรอกข้อมูลและถ่ายภาพยืนยันตัวตนให้ครบถ้วน' });
  }

  const { data, error } = await supabase.from('attendance_records').insert([record]).select();
  if (error) {
    console.error('Check-in insert error:', error);
    return res.status(500).json({ error: error.message });
  }

  res.json({ success: true, data: data[0] });
});

// ดึงข้อมูลการเช็คชื่อ (พร้อมตัดขาดเรียนอัตโนมัติเมื่อพ้นคาบ)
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

// อาจารย์แก้ไขสถานะรายบุคคล + อัปเดต AI Risk Score ตามสถานะใหม่
app.patch('/api/attendance/:id/status', async (req, res) => {
  const { password, status } = req.body;
  if (String(password || '').trim() !== TEACHER_PASSWORD) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }

  const { data: existing } = await supabase
    .from('attendance_records')
    .select('*')
    .eq('id', req.params.id)
    .single();

  const ai = evaluateAiTelemetry({
    distanceMeters: existing?.distance_m ?? null,
    accuracyMeters: existing?.accuracy_m ?? null,
    status,
    timeStr: existing?.time,
  });

  const { data, error } = await supabase
    .from('attendance_records')
    .update({ status, ...ai })
    .eq('id', req.params.id)
    .select();

  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true, data: data[0] });
});

app.listen(PORT, () => {
  console.log(`WorkCheck server running on port ${PORT} • Default Geo-Fence: ${DEFAULT_GEO.zone_name}`);
});