const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const dbOps = require('./database');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, { cors: { origin: '*' } });

app.use(cors());
app.use(express.json());
app.use(express.static('public'));
app.use('/uploads', express.static('uploads'));

// Multer для загрузки изображений
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, 'uploads/'),
  filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname)
});
const upload = multer({ storage });

const JWT_SECRET = 'quiz_secret_key_change_me';

// Middleware аутентификации
const authenticate = (req, res, next) => {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return res.status(403).json({ error: 'Invalid token' });
    req.user = user;
    next();
  });
};

// --- REST API ---
// Регистрация
app.post('/api/register', (req, res) => {
  const { email, password, name, role } = req.body;
  dbOps.getUserByEmail(email, (err, existing) => {
    if (existing) return res.status(400).json({ error: 'User already exists' });
    dbOps.createUser(email, password, name, role, (err) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true });
    });
  });
});

// Логин
app.post('/api/login', (req, res) => {
  const { email, password } = req.body;
  dbOps.getUserByEmail(email, async (err, user) => {
    if (!user) return res.status(400).json({ error: 'User not found' });
    const match = await require('bcrypt').compare(password, user.password);
    if (!match) return res.status(400).json({ error: 'Wrong password' });
    const token = jwt.sign({ id: user.id, email: user.email, role: user.role, name: user.name }, JWT_SECRET);
    res.json({ token, user: { id: user.id, email: user.email, name: user.name, role: user.role } });
  });
});

// Создание квиза
app.post('/api/quiz', authenticate, async (req, res) => {
  const { title, category, timePerQuestion, questions } = req.body;
  dbOps.createQuiz(req.user.id, title, category, timePerQuestion, (err, quizId) => {
    if (err) return res.status(500).json({ error: err.message });
    let qIndex = 0;
    const saveNext = () => {
      if (qIndex >= questions.length) {
        return res.json({ quizId });
      }
      const q = questions[qIndex];
      dbOps.addQuestion(quizId, q.text, q.imageUrl || null, q.type, q.points, qIndex, (err, questionId) => {
        if (err) return res.status(500).json({ error: err.message });
        let optIndex = 0;
        const saveNextOption = () => {
          if (optIndex >= q.options.length) {
            qIndex++;
            saveNext();
            return;
          }
          const opt = q.options[optIndex];
          dbOps.addAnswerOption(questionId, opt.text, opt.isCorrect, optIndex, (err) => {
            if (err) return res.status(500).json({ error: err.message });
            optIndex++;
            saveNextOption();
          });
        };
        saveNextOption();
      });
    };
    saveNext();
  });
});

// Загрузка изображения
app.post('/api/upload', authenticate, upload.single('image'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file' });
  res.json({ url: `/uploads/${req.file.filename}` });
});

// Получение списка квизов организатора
app.get('/api/my-quizzes', authenticate, (req, res) => {
  dbOps.db.all('SELECT * FROM quizzes WHERE organizer_id = ?', [req.user.id], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows);
  });
});

// Получение истории
app.get('/api/history', authenticate, (req, res) => {
  dbOps.getUserHistory(req.user.id, (err, history) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(history);
  });
});

// --- WebSocket ---
const activeRooms = new Map();

io.use((socket, next) => {
  const token = socket.handshake.auth.token;
  if (!token) return next(new Error('Authentication error'));
  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return next(new Error('Invalid token'));
    socket.user = user;
    next();
  });
});

io.on('connection', (socket) => {
  console.log('User connected:', socket.user.email);

  socket.on('createRoom', async ({ quizId }, callback) => {
    const roomCode = Math.random().toString(36).substring(2, 8).toUpperCase();
    dbOps.getQuizWithQuestions(quizId, async (err, data) => {
      if (err || !data.questions.length) {
        return callback({ error: 'Quiz not found or empty' });
      }
      dbOps.createSession(quizId, roomCode, (err, sessionId) => {
        if (err) return callback({ error: err.message });
        const roomData = {
          sessionId: sessionId,
          quizId,
          questions: data.questions,
          currentQuestionIndex: 0,
          status: 'waiting',
          participants: new Map(),
          answers: new Map(),
          timer: null,
          timePerQuestion: 30
        };
        activeRooms.set(roomCode, roomData);
        socket.join(roomCode);
        socket.roomCode = roomCode;
        socket.isMaster = true;
        callback({ roomCode });
      });
    });
  });

  socket.on('joinRoom', ({ roomCode }, callback) => {
    const room = activeRooms.get(roomCode);
    if (!room) {
      dbOps.getSessionByCode(roomCode, (err, session) => {
        if (!session || session.status === 'finished') {
          return callback({ error: 'Room not found or already finished' });
        }
        callback({ error: 'Room not active (organizer not started)' });
      });
      return;
    }
    if (room.status !== 'waiting' && room.status !== 'active') {
      return callback({ error: 'Quiz already finished' });
    }
    const userId = socket.user.id;
    if (!room.participants.has(userId)) {
      room.participants.set(userId, { socketId: socket.id, name: socket.user.name, score: 0 });
    }
    socket.join(roomCode);
    socket.roomCode = roomCode;
    socket.isMaster = false;
    callback({ success: true, status: room.status, currentQuestion: room.status === 'active' ? room.questions[room.currentQuestionIndex] : null });
    io.to(roomCode).emit('participantsUpdate', Array.from(room.participants.values()).map(p => ({ name: p.name, score: p.score })));
  });

  socket.on('startQuiz', ({ roomCode }) => {
    const room = activeRooms.get(roomCode);
    if (!room || socket.roomCode !== roomCode || !socket.isMaster) return;
    if (room.status !== 'waiting') return;
    room.status = 'active';
    room.currentQuestionIndex = 0;
    dbOps.updateSessionStatus(room.sessionId, 'active');
    startQuestion(roomCode);
    io.to(roomCode).emit('quizStarted');
  });

  function startQuestion(roomCode) {
    const room = activeRooms.get(roomCode);
    if (!room || room.status !== 'active') return;
    const q = room.questions[room.currentQuestionIndex];
    if (!q) {
      endQuiz(roomCode);
      return;
    }
    room.currentQuestionAnswers = new Set();
    io.to(roomCode).emit('newQuestion', {
      question: q,
      timeLimit: room.timePerQuestion,
      questionIndex: room.currentQuestionIndex,
      total: room.questions.length
    });
    if (room.timer) clearTimeout(room.timer);
    room.timer = setTimeout(() => {
      nextQuestion(roomCode);
    }, room.timePerQuestion * 1000);
  }

  function nextQuestion(roomCode) {
    const room = activeRooms.get(roomCode);
    if (!room || room.status !== 'active') return;
    room.currentQuestionIndex++;
    if (room.currentQuestionIndex >= room.questions.length) {
      endQuiz(roomCode);
    } else {
      startQuestion(roomCode);
    }
  }

  socket.on('submitAnswer', ({ roomCode, questionId, selectedOptionIds }) => {
    const room = activeRooms.get(roomCode);
    if (!room || room.status !== 'active') return;
    const currentQ = room.questions[room.currentQuestionIndex];
    if (!currentQ || currentQ.id !== questionId) return;
    if (room.currentQuestionAnswers.has(socket.user.id)) return;
    room.currentQuestionAnswers.add(socket.user.id);

    let isCorrect = false;
    let pointsEarned = 0;
    if (currentQ.type === 'single') {
      const correctOption = currentQ.options.find(opt => opt.is_correct === 1);
      if (correctOption && selectedOptionIds.length === 1 && selectedOptionIds[0] === correctOption.id) {
        isCorrect = true;
        pointsEarned = currentQ.points;
      }
    } else {
      const correctIds = currentQ.options.filter(opt => opt.is_correct === 1).map(opt => opt.id);
      const selected = selectedOptionIds.map(Number);
      const allCorrect = correctIds.length === selected.length && correctIds.every(id => selected.includes(id));
      if (allCorrect) {
        isCorrect = true;
        pointsEarned = currentQ.points;
      }
    }

    const participant = room.participants.get(socket.user.id);
    if (participant) {
      participant.score += pointsEarned;
      room.participants.set(socket.user.id, participant);
    }

    dbOps.saveAnswer(room.sessionId, socket.user.id, questionId, selectedOptionIds, isCorrect, pointsEarned, () => {});
    socket.emit('answerResult', { isCorrect, pointsEarned, correctAnswerInfo: currentQ.type === 'single' ? currentQ.options.find(opt => opt.is_correct)?.text : null });

    const leaderboard = Array.from(room.participants.values()).map(p => ({ name: p.name, score: p.score })).sort((a,b) => b.score - a.score);
    io.to(roomCode).emit('leaderboardUpdate', leaderboard);
  });

  socket.on('forceNextQuestion', ({ roomCode }) => {
    const room = activeRooms.get(roomCode);
    if (room && socket.isMaster && socket.roomCode === roomCode && room.status === 'active') {
      if (room.timer) clearTimeout(room.timer);
      nextQuestion(roomCode);
    }
  });

  async function endQuiz(roomCode) {
    const room = activeRooms.get(roomCode);
    if (!room) return;
    room.status = 'finished';
    if (room.timer) clearTimeout(room.timer);

    const finalLeaderboard = Array.from(room.participants.entries()).map(([userId, p]) => ({
      userId,
      name: p.name,
      score: p.score
    })).sort((a, b) => b.score - a.score);

    for (let i = 0; i < finalLeaderboard.length; i++) {
      const p = finalLeaderboard[i];
      await new Promise((resolve) => {
        dbOps.db.run(
          'INSERT INTO results (session_id, user_id, total_points, rank) VALUES (?, ?, ?, ?)',
          [room.sessionId, p.userId, p.score, i + 1],
          (err) => { if (err) console.error(err); resolve(); }
        );
      });
    }

    await new Promise((resolve) => {
      dbOps.updateSessionStatus(room.sessionId, 'finished', resolve);
    });

    io.to(roomCode).emit('quizEnded', {
      leaderboard: finalLeaderboard.map(p => ({ name: p.name, score: p.score }))
    });

    activeRooms.delete(roomCode);
  }

  socket.on('disconnect', () => {
    console.log('User disconnected:', socket.user.email);
  });
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  const fs = require('fs');
  if (!fs.existsSync('uploads')) fs.mkdirSync('uploads');
});