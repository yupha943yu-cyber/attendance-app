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

function matchesSubjectLevel(student, subject) {
  const subClass = String(subject.class_name || '').trim().toLowerCase();
  const subDept = String(subject.department || '').trim().toLowerCase();
  const stuClass = String(student.class_name || '').trim().toLowerCase();
  const stuDept = String(student.department || '').trim().toLowerCase();

  if (subClass && subDept) {
    return stuClass.includes(subClass) && stuDept.includes(subDept);
  }
  if (subClass) {
    return stuClass.includes(subClass) || stuClass === subClass;
  }
  if (subDept) {
    return stuDept.includes(subDept);
  }
  return false;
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
    .map((s) => ({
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
      status: 'ขาดเรียน',
    }));

  if (missingRows.length > 0) {
    await supabase.from('attendance_records').upsert(missingRows, { onConflict: 'id' });
  }
}

// นักเรียนล็อกอินด้วย รหัสนักเรียน ชื่อ แผนก ห้อง -> บันทึกรายชื่ออัตโนมัติ + ผูกเข้าวิชาที่ตรงระดับ/ห้อง
app.post('/api/student/login', async (req, res) => {
  const studentId = String(req.body?.student_id || '').trim();
  const fullName = String(req.body?.full_name || '').trim();
  const department = String(req.body?.department || '').trim();
  const className = String(req.body?.class_name || '').trim();

  if (!studentId || !fullName || !className) {
    return res.status(400).json({ error: 'กรุณากรอก รหัสนักเรียน ชื่อ-นามสกุล และห้องเรียน/ระดับชั้น' });
  }

  const studentRow = {
    student_id: studentId,
    full_name: fullName,
    department,
    class_name: className,
    last_login_at: new Date().toISOString(),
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

// สร้างรายวิชาใหม่ และดึงรายชื่อนักเรียนตามระดับ/ห้องเรียนที่อาจารย์เลือกเข้ามาให้ทันที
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

// นักเรียนบันทึกการเช็คชื่อ
app.post('/api/attendance', async (req, res) => {
  const body = req.body || {};
  const nowBkk = getNowBangkok();

  let subjectName = body.subject_name || '';
  let status = body.status || 'มาเรียน';

  if (body.subject_id) {
    const { data: subject } = await supabase
      .from('subjects')
      .select('*')
      .eq('id', body.subject_id)
      .single();

    if (subject) {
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

  const record = {
    id: body.id || `ATT_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    subject_id: body.subject_id || null,
    subject_name: subjectName,
    student_id: String(body.student_id || '').trim(),
    full_name: String(body.full_name || '').trim(),
    department: String(body.department || '').trim(),
    class_name: String(body.class_name || '').trim(),
    date: body.date || nowBkk.date,
    time: body.time || nowBkk.time,
    photo: body.photo || '',
    latitude: body.latitude !== undefined ? Number(body.latitude) : null,
    longitude: body.longitude !== undefined ? Number(body.longitude) : null,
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

// อาจารย์แก้ไขสถานะรายบุคคล
app.patch('/api/attendance/:id/status', async (req, res) => {
  const { password, status } = req.body;
  if (String(password || '').trim() !== TEACHER_PASSWORD) {
    return res.status(401).json({ error: 'รหัสผ่านอาจารย์ไม่ถูกต้อง' });
  }

  const { data, error } = await supabase
    .from('attendance_records')
    .update({ status })
    .eq('id', req.params.id)
    .select();

  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true, data: data[0] });
});

app.listen(PORT, () => {
  console.log(`WorkCheck server running on port ${PORT}`);
});