const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const bcrypt = require('bcrypt');

const db = new sqlite3.Database(path.join(__dirname, 'quiz.db'));

db.serialize(() => {
  db.run(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT UNIQUE,
    password TEXT,
    name TEXT,
    role TEXT CHECK(role IN ('organizer', 'participant'))
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS quizzes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    organizer_id INTEGER,
    title TEXT,
    category TEXT,
    time_per_question INTEGER,
    FOREIGN KEY(organizer_id) REFERENCES users(id)
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    quiz_id INTEGER,
    text TEXT,
    image_url TEXT,
    type TEXT CHECK(type IN ('single', 'multiple')),
    points INTEGER,
    order_index INTEGER,
    FOREIGN KEY(quiz_id) REFERENCES quizzes(id)
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS answer_options (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    question_id INTEGER,
    text TEXT,
    is_correct INTEGER,
    order_index INTEGER,
    FOREIGN KEY(question_id) REFERENCES questions(id)
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    quiz_id INTEGER,
    room_code TEXT UNIQUE,
    status TEXT,
    started_at INTEGER,
    finished_at INTEGER,
    current_question_index INTEGER DEFAULT 0
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS answers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER,
    user_id INTEGER,
    question_id INTEGER,
    selected_option_ids TEXT,
    is_correct INTEGER,
    points_earned INTEGER,
    answered_at INTEGER
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER,
    user_id INTEGER,
    total_points INTEGER,
    rank INTEGER
  )`);
});

const getUserByEmail = (email, callback) => {
  db.get('SELECT * FROM users WHERE email = ?', [email], callback);
};

const createUser = (email, password, name, role, callback) => {
  bcrypt.hash(password, 10, (err, hash) => {
    if (err) return callback(err);
    db.run('INSERT INTO users (email, password, name, role) VALUES (?, ?, ?, ?)',
      [email, hash, name, role], callback);
  });
};

const createQuiz = (organizerId, title, category, timePerQuestion, callback) => {
  db.run('INSERT INTO quizzes (organizer_id, title, category, time_per_question) VALUES (?, ?, ?, ?)',
    [organizerId, title, category, timePerQuestion], function(err) {
      callback(err, this.lastID);
    });
};

const addQuestion = (quizId, text, imageUrl, type, points, orderIndex, callback) => {
  db.run('INSERT INTO questions (quiz_id, text, image_url, type, points, order_index) VALUES (?, ?, ?, ?, ?, ?)',
    [quizId, text, imageUrl, type, points, orderIndex], function(err) {
      callback(err, this.lastID);
    });
};

const addAnswerOption = (questionId, text, isCorrect, orderIndex, callback) => {
  db.run('INSERT INTO answer_options (question_id, text, is_correct, order_index) VALUES (?, ?, ?, ?)',
    [questionId, text, isCorrect ? 1 : 0, orderIndex], callback);
};

const getQuizWithQuestions = (quizId, callback) => {
  db.all('SELECT * FROM questions WHERE quiz_id = ? ORDER BY order_index', [quizId], (err, questions) => {
    if (err) return callback(err);
    if (!questions.length) return callback(null, { questions: [] });
    let pending = questions.length;
    const fullQuestions = [];
    questions.forEach((q, idx) => {
      db.all('SELECT * FROM answer_options WHERE question_id = ? ORDER BY order_index', [q.id], (err, options) => {
        fullQuestions.push({ ...q, options });
        if (--pending === 0) callback(null, { questions: fullQuestions });
      });
    });
  });
};

const createSession = (quizId, roomCode, callback) => {
  db.run('INSERT INTO sessions (quiz_id, room_code, status) VALUES (?, ?, ?)',
    [quizId, roomCode, 'waiting'], function(err) {
      callback(err, this.lastID);
    });
};

const getSessionByCode = (roomCode, callback) => {
  db.get('SELECT * FROM sessions WHERE room_code = ?', [roomCode], callback);
};

const updateSessionStatus = (sessionId, status, callback) => {
  db.run('UPDATE sessions SET status = ? WHERE id = ?', [status, sessionId], callback);
};

const updateCurrentQuestion = (sessionId, questionIndex, callback) => {
  db.run('UPDATE sessions SET current_question_index = ? WHERE id = ?', [questionIndex, sessionId], callback);
};

const saveAnswer = (sessionId, userId, questionId, selectedOptionIds, isCorrect, pointsEarned, callback) => {
  db.run(`INSERT INTO answers (session_id, user_id, question_id, selected_option_ids, is_correct, points_earned, answered_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [sessionId, userId, questionId, JSON.stringify(selectedOptionIds), isCorrect ? 1 : 0, pointsEarned, Date.now()], callback);
};

const getSessionResults = (sessionId, callback) => {
  db.all(`SELECT u.id, u.name, SUM(a.points_earned) as total_points
          FROM answers a
          JOIN users u ON a.user_id = u.id
          WHERE a.session_id = ?
          GROUP BY u.id
          ORDER BY total_points DESC`, [sessionId], callback);
};

const saveResults = (sessionId, results, callback) => {
  const stmt = db.prepare('INSERT INTO results (session_id, user_id, total_points, rank) VALUES (?, ?, ?, ?)');
  results.forEach((r, idx) => {
    stmt.run(sessionId, r.id, r.total_points, idx + 1);
  });
  stmt.finalize(callback);
};

const getUserHistory = (userId, callback) => {
  db.all(`SELECT s.room_code, q.title, r.total_points, r.rank
          FROM results r
          JOIN sessions s ON r.session_id = s.id
          JOIN quizzes q ON s.quiz_id = q.id
          WHERE r.user_id = ?`, [userId], (err, participated) => {
    if (err) return callback(err);
    db.all(`SELECT q.title, s.room_code, s.status
            FROM sessions s
            JOIN quizzes q ON s.quiz_id = q.id
            WHERE q.organizer_id = ?`, [userId], (err, organized) => {
      if (err) return callback(err);
      callback(null, { participated: participated || [], organized: organized || [] });
    });
  });
};

module.exports = {
  db,
  getUserByEmail,
  createUser,
  createQuiz,
  addQuestion,
  addAnswerOption,
  getQuizWithQuestions,
  createSession,
  getSessionByCode,
  updateSessionStatus,
  updateCurrentQuestion,
  saveAnswer,
  getSessionResults,
  saveResults,
  getUserHistory
};