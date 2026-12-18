require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const PORT = process.env.PORT || 3000;
const TEACHER_PASSWORD = process.env.TEACHER_PASSWORD || '1234';

app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// เชื่อมต่อ Supabase หากตั้งค่าครบ หรือใช้โหมดหน่วยความจำสำรองอัตโนมัติ
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const supabase = supabaseUrl && supabaseKey ? createClient(supabaseUrl, supabaseKey) : null;

const memoryStore = {
  geoFence: {
    id: 'default-geo',
    zone_name:
      process.env.DEFAULT_ZONE_NAME ||
      'Chonburi Vocational College, 388 หมู่ 5 Ban Suan, Chon Buri District, Chon Buri 20000',
    latitude: Number(process.env.DEFAULT_LAT || 13.3616),
    longitude: Number(process.env.DEFAULT_LNG || 100.9852),
    radius_meters: Number(process.env.DEFAULT_RADIUS_M || 7000),
    enforce_login: true,
    enforce_checkin: true,
  },
  students: [],
  subjects: [
    {
      id: 'sub-20204-2001',
      subject_code: '20204-2001',
      subject_name: 'ระบบสารสนเทศเพื่อการจัดการ',
      department: 'เทคโนโลยีธุรกิจดิจิทัล',
      class_name: 'ปวช.3/2',
      day_of_week: 'จันทร์',
      start_time: '08:30',
      end_time: '10:30',
    },
  ],
  rosters: [],
  attendance: [],
  auditLogs: [],
};

function makeId(prefix = 'id') {
  return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
}

function nowBangkokParts() {
  const now = new Date();
  const date = now.toLocaleDateString('sv-SE', { timeZone: 'Asia/Bangkok' });
  const time = now.toLocaleTimeString('th-TH', {
    timeZone: 'Asia/Bangkok',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return { now, date, time };
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 10) / 10;
}

function computeAiRisk({ distance_m, radius_m, timeStr, startTimeStr }) {
  let score = 0;
  const reasons = [];

  if (Number.isFinite(Number(distance_m)) && Number.isFinite(Number(radius_m)) && radius_m > 0) {
    const ratio = Number(distance_m) / Number(radius_m);
    if (ratio > 1) {
      score += 65;
      reasons.push('อยู่นอกระยะที่กำหนด');
    } else if (ratio > 0.8) {
      score += 30;
      reasons.push('อยู่ใกล้ขอบระยะที่กำหนด');
    }
  }

  if (timeStr && startTimeStr) {
    const [th, tm] = timeStr.split(':').map(Number);
    const [sh, sm] = startTimeStr.split(':').map(Number);
    if ([th, tm, sh, sm].every(Number.isFinite)) {
      const diffMin = th * 60 + tm - (sh * 60 + sm);
      if (diffMin > 15) {
        score += 35;
        reasons.push(`สายเกิน 15 นาที (+${diffMin} น.)`);
      } else if (diffMin > 0) {
        score += 15;
        reasons.push(`สาย +${diffMin} นาที`);
      }
    }
  }

  score = Math.min(100, score);
  let label = 'ปกติ';
  if (score >= 60) label = 'ความเสี่ยงสูง';
  else if (score >= 28) label = 'ควรติดตาม';

  return {
    ai_risk_score: score,
    ai_risk_label: label,
    ai_note: reasons.length > 0 ? reasons.join(' • ') : 'พิกัดและเวลาอยู่ในเกณฑ์ปกติ',
  };
}

function isTeacherAuthorized(password) {
  return Boolean(password) && String(password) === String(TEACHER_PASSWORD);
}

async function addAuditLog(event_type, detail) {
  const entry = {
    id: makeId('log'),
    event_type,
    detail,
    created_at: new Date().toISOString(),
  };
  memoryStore.auditLogs.unshift(entry);
  memoryStore.auditLogs = memoryStore.auditLogs.slice(0, 100);

  if (supabase) {
    try {
      await supabase.from('audit_logs').insert(entry);
    } catch (_) {}
  }
}

async function getGeoFenceConfig() {
  if (supabase) {
    try {
      const { data, error } = await supabase.from('geo_fence').select('*').limit(1).single();
      if (!error && data) {
        memoryStore.geoFence = { ...memoryStore.geoFence, ...data };
      }
    } catch (_) {}
  }
  return memoryStore.geoFence;
}

async function getAllSubjects() {
  if (supabase) {
    try {
      const { data, error } = await supabase.from('subjects').select('*').order('subject_code');
      if (!error && Array.isArray(data)) {
        memoryStore.subjects = data;
      }
    } catch (_) {}
  }
  return memoryStore.subjects;
}

function syncStudentToMatchingSubjects(student) {
  const stuDept = String(student.department || '').trim().toLowerCase();
  const stuClass = String(student.class_name || '').trim().toLowerCase();
  let matchedCount = 0;

  for (const sub of memoryStore.subjects) {
    const subDept = String(sub.department || '').trim().toLowerCase();
    const subClass = String(sub.class_name || '').trim().toLowerCase();
    const deptOk = !subDept || (stuDept && (stuDept.includes(subDept) || subDept.includes(stuDept)));
    const classOk = !subClass || (stuClass && (stuClass.includes(subClass) || subClass.includes(stuClass)));

    if (deptOk && classOk) {
      const exists = memoryStore.rosters.some(
        (r) => r.subject_id === sub.id && String(r.student_id) === String(student.student_id)
      );
      if (!exists) {
        memoryStore.rosters.push({
          id: makeId('rst'),
          subject_id: sub.id,
          student_id: student.student_id,
          full_name: student.full_name,
          department: student.department || '',
          class_name: student.class_name || '',
        });
        matchedCount += 1;
      }
    }
  }
  return matchedCount;
}

// ---------------- Geo-Fence Endpoints ----------------
app.get('/api/geo-fence', async (_req, res) => {
  const cfg = await getGeoFenceConfig();
  res.json(cfg);
});

app.put('/api/geo-fence', async (req, res) => {
  const { password, zone_name, latitude, longitude, radius_meters, enforce_login, enforce_checkin } =
    req.body || {};
  if (!isTeacherAuthorized(password)) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }

  const lat = Number(latitude);
  const lng = Number(longitude);
  const rad = Number(radius_meters);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(rad) || rad <= 0) {
    return res.status(400).json({ error: 'กรุณาระบุพิกัดและระยะที่อนุญาตให้ถูกต้อง' });
  }

  memoryStore.geoFence = {
    ...memoryStore.geoFence,
    zone_name: (zone_name || '').trim() || memoryStore.geoFence.zone_name,
    latitude: lat,
    longitude: lng,
    radius_meters: rad,
    enforce_login: Boolean(enforce_login),
    enforce_checkin: Boolean(enforce_checkin),
  };

  if (supabase) {
    try {
      await supabase.from('geo_fence').upsert(memoryStore.geoFence);
    } catch (_) {}
  }

  await addAuditLog(
    'GEO_FENCE_UPDATED',
    `อัปเดตพื้นที่ "${memoryStore.geoFence.zone_name}" รัศมี ${rad} ม. (${lat}, ${lng})`
  );
  res.json({ ok: true, config: memoryStore.geoFence });
});

// ---------------- Student Login & Directory ----------------
app.post('/api/student/login', async (req, res) => {
  const { student_id, full_name, department, class_name, latitude, longitude, accuracy_m, device_fingerprint } =
    req.body || {};

  if (!student_id || !full_name || !class_name) {
    return res.status(400).json({ error: 'กรุณากรอกรหัสนักเรียน ชื่อ-นามสกุล และห้องเรียน' });
  }

  const cfg = await getGeoFenceConfig();
  const hasCoords = Number.isFinite(Number(latitude)) && Number.isFinite(Number(longitude));
  const distance_m = hasCoords
    ? haversineMeters(Number(latitude), Number(longitude), Number(cfg.latitude), Number(cfg.longitude))
    : null;

  if (cfg.enforce_login) {
    if (!hasCoords) {
      await addAuditLog('LOGIN_BLOCKED_NO_GPS', `รหัส ${student_id} (${full_name}) พยายามล็อกอินโดยไม่ส่งพิกัด GPS`);
      return res.status(403).json({ error: 'ไม่พบพิกัด GPS กรุณาอนุญาตตำแหน่งที่ตั้งก่อนล็อกอิน' });
    }
    if (distance_m > Number(cfg.radius_meters)) {
      await addAuditLog(
        'LOGIN_BLOCKED_OUT_OF_ZONE',
        `รหัส ${student_id} (${full_name}) อยู่นอกระยะ ${distance_m} ม. / เกณฑ์ ${cfg.radius_meters} ม.`
      );
      return res.status(403).json({
        error: `อยู่นอกพื้นที่ล็อกพิกัด (${distance_m} ม. เกินเกณฑ์ ${cfg.radius_meters} ม.) ไม่สามารถล็อกอินได้`,
      });
    }
  }

  const studentRecord = {
    student_id: String(student_id).trim(),
    full_name: String(full_name).trim(),
    department: String(department || '').trim(),
    class_name: String(class_name).trim(),
    last_latitude: hasCoords ? Number(latitude) : null,
    last_longitude: hasCoords ? Number(longitude) : null,
    last_accuracy_m: accuracy_m ?? null,
    last_distance_m: distance_m,
    device_fingerprint: device_fingerprint || null,
    updated_at: new Date().toISOString(),
  };

  const idx = memoryStore.students.findIndex((s) => s.student_id === studentRecord.student_id);
  if (idx >= 0) {
    memoryStore.students[idx] = { ...memoryStore.students[idx], ...studentRecord };
  } else {
    memoryStore.students.push(studentRecord);
  }

  if (supabase) {
    try {
      await supabase.from('students').upsert(studentRecord, { onConflict: 'student_id' });
    } catch (_) {}
  }

  const autoAdded = syncStudentToMatchingSubjects(studentRecord);
  await addAuditLog(
    'STUDENT_LOGIN_OK',
    `${studentRecord.student_id} ${studentRecord.full_name} (${studentRecord.class_name}) ระยะ ${distance_m ?? '-'} ม. • จับคู่วิชาใหม่ +${autoAdded}`
  );

  res.json({ ok: true, student: studentRecord, autoMatchedSubjects: autoAdded });
});

app.get('/api/students', async (_req, res) => {
  if (supabase) {
    try {
      const { data, error } = await supabase.from('students').select('*');
      if (!error && Array.isArray(data)) {
        memoryStore.students = data;
      }
    } catch (_) {}
  }
  res.json(memoryStore.students);
});

// ---------------- Subjects & Roster ----------------
app.get('/api/subjects', async (_req, res) => {
  const list = await getAllSubjects();
  res.json(list);
});

app.post('/api/subjects', async (req, res) => {
  const { password, subject_code, subject_name, department, class_name, day_of_week, start_time, end_time } =
    req.body || {};

  if (!isTeacherAuthorized(password)) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }
  if (!subject_code || !subject_name) {
    return res.status(400).json({ error: 'กรุณากรอกรหัสวิชาและชื่อรายวิชา' });
  }

  const newSub = {
    id: makeId('sub'),
    subject_code: String(subject_code).trim(),
    subject_name: String(subject_name).trim(),
    department: String(department || '').trim(),
    class_name: String(class_name || '').trim(),
    day_of_week: String(day_of_week || '').trim(),
    start_time: String(start_time || '08:30').trim(),
    end_time: String(end_time || '10:30').trim(),
  };

  memoryStore.subjects.push(newSub);
  if (supabase) {
    try {
      await supabase.from('subjects').insert(newSub);
    } catch (_) {}
  }

  const subDept = newSub.department.toLowerCase();
  const subClass = newSub.class_name.toLowerCase();
  let autoRosterCount = 0;

  for (const stu of memoryStore.students) {
    const stuDept = String(stu.department || '').trim().toLowerCase();
    const stuClass = String(stu.class_name || '').trim().toLowerCase();
    const deptOk = !subDept || (stuDept && (stuDept.includes(subDept) || subDept.includes(stuDept)));
    const classOk = !subClass || (stuClass && (stuClass.includes(subClass) || subClass.includes(stuClass)));

    if (deptOk && classOk) {
      const exists = memoryStore.rosters.some(
        (r) => r.subject_id === newSub.id && r.student_id === stu.student_id
      );
      if (!exists) {
        memoryStore.rosters.push({
          id: makeId('rst'),
          subject_id: newSub.id,
          student_id: stu.student_id,
          full_name: stu.full_name,
          department: stu.department || '',
          class_name: stu.class_name || '',
        });
        autoRosterCount += 1;
      }
    }
  }

  await addAuditLog(
    'SUBJECT_CREATED',
    `สร้างวิชา ${newSub.subject_code} ${newSub.subject_name} (${newSub.class_name || 'ทุกห้อง'}) • ดึงรายชื่อ ${autoRosterCount} คน`
  );

  res.status(201).json({ ...newSub, autoRosterCount });
});

app.delete('/api/subjects/:id', async (req, res) => {
  const { password } = req.body || {};
  if (!isTeacherAuthorized(password)) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }
  const { id } = req.params;
  memoryStore.subjects = memoryStore.subjects.filter((s) => s.id !== id);
  memoryStore.rosters = memoryStore.rosters.filter((r) => r.subject_id !== id);

  if (supabase) {
    try {
      await supabase.from('rosters').delete().eq('subject_id', id);
      await supabase.from('subjects').delete().eq('id', id);
    } catch (_) {}
  }

  res.json({ ok: true });
});

app.get('/api/roster/:subjectId', (req, res) => {
  const { subjectId } = req.params;
  const className = String(req.query.class_name || '').trim().toLowerCase();
  let rows = memoryStore.rosters.filter((r) => r.subject_id === subjectId);
  if (className) {
    rows = rows.filter((r) => String(r.class_name || '').trim().toLowerCase() === className);
  }
  res.json(rows);
});

app.post('/api/roster/upload', (req, res) => {
  const { password, subject_id, default_department, default_class_name, students } = req.body || {};
  if (!isTeacherAuthorized(password)) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }
  if (!subject_id || !Array.isArray(students)) {
    return res.status(400).json({ error: 'ข้อมูลรายชื่อไม่ถูกต้อง' });
  }

  let added = 0;
  for (const s of students) {
    if (!s || !s.student_id || !s.full_name) continue;
    const sid = String(s.student_id).trim();
    const exists = memoryStore.rosters.some((r) => r.subject_id === subject_id && r.student_id === sid);
    if (!exists) {
      memoryStore.rosters.push({
        id: makeId('rst'),
        subject_id,
        student_id: sid,
        full_name: String(s.full_name).trim(),
        department: String(s.department || default_department || '').trim(),
        class_name: String(s.class_name || default_class_name || '').trim(),
      });
      added += 1;
    }
  }

  res.json({ ok: true, count: added });
});

app.delete('/api/roster/:id', (req, res) => {
  const { password } = req.body || {};
  if (!isTeacherAuthorized(password)) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }
  memoryStore.rosters = memoryStore.rosters.filter((r) => r.id !== req.params.id);
  res.json({ ok: true });
});

app.delete('/api/roster/subject/:subjectId', (req, res) => {
  const { password } = req.body || {};
  if (!isTeacherAuthorized(password)) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }
  memoryStore.rosters = memoryStore.rosters.filter((r) => r.subject_id !== req.params.subjectId);
  res.json({ ok: true });
});

// ---------------- Attendance & AI Risk Telemetry ----------------
app.post('/api/attendance', async (req, res) => {
  const {
    subject_id,
    subject_name,
    student_id,
    full_name,
    department,
    class_name,
    photo,
    latitude,
    longitude,
    accuracy_m,
  } = req.body || {};

  if (!student_id || !full_name) {
    return res.status(400).json({ error: 'ข้อมูลนักศึกษาไม่ครบถ้วน' });
  }

  const cfg = await getGeoFenceConfig();
  const hasCoords = Number.isFinite(Number(latitude)) && Number.isFinite(Number(longitude));
  const distance_m = hasCoords
    ? haversineMeters(Number(latitude), Number(longitude), Number(cfg.latitude), Number(cfg.longitude))
    : null;

  if (cfg.enforce_checkin) {
    if (!hasCoords) {
      await addAuditLog('CHECKIN_BLOCKED_NO_GPS', `รหัส ${student_id} (${full_name}) พยายามเช็คชื่อโดยไม่มีพิกัด GPS`);
      return res.status(403).json({ error: 'ไม่พบพิกัด GPS กรุณาอัปเดตพิกัดก่อนบันทึกการเช็คชื่อ' });
    }
    if (distance_m > Number(cfg.radius_meters)) {
      await addAuditLog(
        'CHECKIN_BLOCKED_OUT_OF_ZONE',
        `รหัส ${student_id} (${full_name}) อยู่นอกระยะ ${distance_m} ม. / เกณฑ์ ${cfg.radius_meters} ม.`
      );
      return res.status(403).json({
        error: `อยู่นอกระยะที่กำหนด (${distance_m} ม. เกินเกณฑ์ ${cfg.radius_meters} ม.) ไม่สามารถบันทึกการเช็คชื่อได้`,
      });
    }
  }

  const subjectsList = await getAllSubjects();
  const subObj = subjectsList.find((s) => s.id === subject_id) || null;
  const { date, time } = nowBangkokParts();

  let status = 'มาเรียน';
  if (subObj && subObj.start_time) {
    const [th, tm] = time.split(':').map(Number);
    const [sh, sm] = String(subObj.start_time).split(':').map(Number);
    if ([th, tm, sh, sm].every(Number.isFinite) && th * 60 + tm - (sh * 60 + sm) > 15) {
      status = 'มาสาย';
    }
  }

  const ai = computeAiRisk({
    distance_m,
    radius_m: cfg.radius_meters,
    timeStr: time,
    startTimeStr: subObj ? subObj.start_time : null,
  });

  const record = {
    id: makeId('att'),
    subject_id: subObj ? subObj.id : subject_id || null,
    subject_name:
      subject_name || (subObj ? `${subObj.subject_code} ${subObj.subject_name}` : 'รายวิชาทั่วไป'),
    student_id: String(student_id).trim(),
    full_name: String(full_name).trim(),
    department: String(department || '').trim(),
    class_name: String(class_name || '').trim(),
    photo: photo || '',
    latitude: hasCoords ? Number(latitude) : null,
    longitude: hasCoords ? Number(longitude) : null,
    accuracy_m: accuracy_m ?? null,
    distance_m,
    date,
    time,
    status,
    ...ai,
    created_at: new Date().toISOString(),
  };

  memoryStore.attendance.unshift(record);
  if (supabase) {
    try {
      await supabase.from('attendance').insert(record);
    } catch (_) {}
  }

  await addAuditLog(
    'ATTENDANCE_RECORDED',
    `${record.student_id} ${record.full_name} • ${record.subject_name} • ${record.status} (${distance_m ?? '-'} ม.) • AI:${record.ai_risk_score}`
  );

  res.status(201).json({ ok: true, data: record });
});

app.get('/api/attendance', async (req, res) => {
  const { class_name, subject_id, student_id, date } = req.query || {};

  // บันทึกสถานะ "ขาดเรียน" อัตโนมัติหากเลือกวิชาและวันที่พ้นเวลาสิ้นสุดคาบแล้ว
  if (subject_id && date) {
    const subjectsList = await getAllSubjects();
    const sub = subjectsList.find((s) => s.id === subject_id);
    const { date: todayStr, time: nowStr } = nowBangkokParts();

    const isPastPeriod =
      sub &&
      sub.end_time &&
      (String(date) < todayStr || (String(date) === todayStr && nowStr > String(sub.end_time)));

    if (isPastPeriod) {
      const rosterForSub = memoryStore.rosters.filter((r) => r.subject_id === subject_id);
      for (const r of rosterForSub) {
        const alreadyRecorded = memoryStore.attendance.some(
          (a) =>
            a.subject_id === subject_id &&
            a.date === String(date) &&
            String(a.student_id) === String(r.student_id)
        );
        if (!alreadyRecorded) {
          memoryStore.attendance.push({
            id: makeId('att'),
            subject_id,
            subject_name: `${sub.subject_code} ${sub.subject_name}`,
            student_id: r.student_id,
            full_name: r.full_name,
            department: r.department || '',
            class_name: r.class_name || '',
            photo: '',
            latitude: null,
            longitude: null,
            accuracy_m: null,
            distance_m: null,
            date: String(date),
            time: '-',
            status: 'ขาดเรียน',
            ai_risk_score: 75,
            ai_risk_label: 'ความเสี่ยงสูง',
            ai_note: 'ไม่พบการเช็คชื่อเมื่อสิ้นสุดคาบเรียน',
            created_at: new Date().toISOString(),
          });
        }
      }
    }
  }

  let rows = [...memoryStore.attendance];
  if (class_name) {
    const targetClass = String(class_name).trim().toLowerCase();
    rows = rows.filter((r) => String(r.class_name || '').trim().toLowerCase() === targetClass);
  }
  if (subject_id) {
    rows = rows.filter((r) => r.subject_id === subject_id);
  }
  if (student_id) {
    const targetSid = String(student_id).trim().toLowerCase();
    rows = rows.filter((r) => String(r.student_id || '').trim().toLowerCase().includes(targetSid));
  }
  if (date) {
    rows = rows.filter((r) => r.date === String(date));
  }

  res.json(rows);
});

app.patch('/api/attendance/:id/status', async (req, res) => {
  const { password, status } = req.body || {};
  if (!isTeacherAuthorized(password)) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }

  const item = memoryStore.attendance.find((r) => r.id === req.params.id);
  if (!item) {
    return res.status(404).json({ error: 'ไม่พบรายการเช็คชื่อ' });
  }

  item.status = status;
  if (supabase) {
    try {
      await supabase.from('attendance').update({ status }).eq('id', req.params.id);
    } catch (_) {}
  }

  await addAuditLog('STATUS_UPDATED', `อาจารย์ปรับสถานะ ${item.student_id} (${item.full_name}) เป็น "${status}"`);
  res.json({ ok: true, data: item });
});

app.get('/api/ai/telemetry', (req, res) => {
  const { password } = req.query || {};
  if (!isTeacherAuthorized(password)) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }
  res.json(memoryStore.auditLogs);
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`WorkCheck server running on http://localhost:${PORT}`);
});