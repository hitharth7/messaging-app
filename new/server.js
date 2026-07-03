const express = require('express');
const { createServer } = require('http');
const { Server } = require('socket.io');
const { createClient } = require('redis');
const { Kafka } = require('kafkajs');
const { PrismaClient } = require('@prisma/client');
const hljs = require('highlight.js');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
require('dotenv').config();

const app = express();

const JWT_SECRET = process.env.JWT_SECRET || 'devroom-super-secret-jwt-key-change-in-production';
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || 'http://localhost:5173';

// CORS Middleware
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', CLIENT_ORIGIN);
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

app.use(express.json({ limit: '5mb' })); // limit avatar payloads

// --- Rate Limiting ---
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20,                   // max 20 auth attempts per window
  message: { error: 'Too many requests, please try again later.' }
});
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,       // 1 minute
  max: 120                   // 120 req/min on general API
});

app.use('/api/auth', authLimiter);
app.use('/api', apiLimiter);

const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: { origin: '*' }
});
const prisma = new PrismaClient();
const SERVER_ID = process.env.SERVER_ID || `server-${Math.random().toString(36).substring(2, 9)}`;

const redis = createClient({ url: process.env.REDIS_URL || 'redis://localhost:6379' });
redis.on('error', (err) => console.error('Redis Client Error', err));

const kafka = new Kafka({ 
  clientId: 'devroom-node', 
  brokers: [(process.env.KAFKA_BROKERS || 'localhost:9092')] 
});
const producer = kafka.producer();
const consumer = kafka.consumer({ groupId: `devroom-group-${SERVER_ID}` });

// --- JWT Middleware ---
function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1]; // "Bearer <token>"
  if (!token) return res.status(401).json({ error: 'No token provided' });

  jwt.verify(token, JWT_SECRET, (err, payload) => {
    if (err) return res.status(401).json({ error: 'Invalid or expired token' });
    req.user = payload; // { userId, username }
    next();
  });
}

// Helper to issue JWT
function issueToken(user) {
  return jwt.sign(
    { userId: user.id, username: user.username },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
}

// Helper to get or create a direct room between two users
async function getOrCreateDirectRoom(userAId, userBId) {
  const rooms = await prisma.room.findMany({
    where: {
      type: 'DIRECT',
      AND: [
        { participants: { some: { userId: userAId } } },
        { participants: { some: { userId: userBId } } }
      ]
    },
    include: {
      participants: true
    }
  });

  const directRoom = rooms.find(r => r.participants.length === 2);
  if (directRoom) return directRoom;

  return await prisma.room.create({
    data: {
      type: 'DIRECT',
      participants: {
        create: [
          { userId: userAId },
          { userId: userBId }
        ]
      }
    }
  });
}

// --- Auth Endpoints ---
app.post('/api/auth/register', async (req, res) => {
  try {
    const { username, email, password } = req.body;
    if (!username || !email || !password) {
      return res.status(400).json({ error: 'Missing username, email, or password' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    const existingUser = await prisma.user.findFirst({
      where: { OR: [{ username }, { email }] }
    });
    if (existingUser) {
      return res.status(400).json({ error: 'Username or email already exists' });
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
    const passwordHash = `${salt}:${hash}`;

    const newUser = await prisma.user.create({
      data: { username, email, passwordHash }
    });

    const token = issueToken(newUser);

    res.status(201).json({
      id: newUser.id,
      username: newUser.username,
      email: newUser.email,
      avatarUrl: newUser.avatarUrl,
      token
    });
  } catch (err) {
    console.error('Registration error:', err);
    res.status(500).json({ error: 'Failed to register user' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: 'Missing username or password' });
    }

    const user = await prisma.user.findUnique({ where: { username } });
    if (!user) {
      return res.status(400).json({ error: 'Invalid username or password' });
    }

    const [salt, storedHash] = user.passwordHash.split(':');
    // Support both old (1000 iterations) and new (100000 iterations) hashes
    let hashAttempt = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
    if (hashAttempt !== storedHash) {
      // Try legacy 1000-iteration hash for accounts created before this update
      hashAttempt = crypto.pbkdf2Sync(password, salt, 1000, 64, 'sha512').toString('hex');
      if (hashAttempt !== storedHash) {
        return res.status(400).json({ error: 'Invalid username or password' });
      }
    }

    const token = issueToken(user);

    res.json({
      id: user.id,
      username: user.username,
      email: user.email,
      avatarUrl: user.avatarUrl,
      token
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Failed to login' });
  }
});

// Update Profile Photo (protected)
app.put('/api/users/profile', authenticateToken, async (req, res) => {
  try {
    const { avatarUrl } = req.body;
    const userId = req.user.userId;
    if (!avatarUrl) {
      return res.status(400).json({ error: 'Missing avatarUrl' });
    }

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: { avatarUrl }
    });

    res.json({
      id: updatedUser.id,
      username: updatedUser.username,
      email: updatedUser.email,
      avatarUrl: updatedUser.avatarUrl
    });
  } catch (err) {
    console.error('Update profile error:', err);
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

// Save E2EE Public Key (protected)
app.put('/api/users/publicKey', authenticateToken, async (req, res) => {
  try {
    const { publicKey } = req.body;
    const userId = req.user.userId;
    if (!publicKey) return res.status(400).json({ error: 'Missing publicKey' });

    await prisma.user.update({
      where: { id: userId },
      data: { publicKey }
    });
    res.json({ success: true });
  } catch (err) {
    console.error('Save public key error:', err);
    res.status(500).json({ error: 'Failed to save public key' });
  }
});

// Health Check (public)
app.get('/health', (req, res) => {
  res.json({ status: 'ok', node: SERVER_ID, timestamp: new Date().toISOString() });
});

// --- User & Message Endpoints (all protected) ---
app.get('/api/users', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const users = await prisma.user.findMany({
      where: { NOT: { id: userId } },
      select: { id: true, username: true, email: true, avatarUrl: true, publicKey: true }
    });

    const usersWithStatus = await Promise.all(users.map(async (u) => {
      const status = await redis.get(`user:${u.id}:status`) || 'offline';
      return { ...u, status };
    }));

    res.json(usersWithStatus);
  } catch (err) {
    console.error('List Users Error:', err);
    res.status(500).json({ error: 'Failed to list users' });
  }
});

app.get('/api/chats/recent', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;

    const rooms = await prisma.room.findMany({
      where: {
        type: 'DIRECT',
        participants: { some: { userId } }
      },
      include: {
        participants: {
          include: {
            user: { select: { id: true, username: true, email: true, avatarUrl: true, publicKey: true } }
          }
        },
        messages: { orderBy: { createdAt: 'desc' }, take: 1 }
      }
    });

    const recentChats = rooms.map(room => {
      const otherParticipant = room.participants.find(p => p.userId !== userId);
      return {
        roomId: room.id,
        user: otherParticipant ? otherParticipant.user : null,
        lastMessage: room.messages[0] || null
      };
    }).filter(chat => chat.user !== null);

    // Deduplicate by other user's ID
    const seenUsers = new Set();
    const uniqueChats = [];
    for (const chat of recentChats) {
      if (!seenUsers.has(chat.user.id)) {
        seenUsers.add(chat.user.id);
        uniqueChats.push(chat);
      }
    }

    uniqueChats.sort((a, b) => {
      const timeA = a.lastMessage ? new Date(a.lastMessage.createdAt) : new Date(0);
      const timeB = b.lastMessage ? new Date(b.lastMessage.createdAt) : new Date(0);
      return timeB - timeA;
    });

    res.json(uniqueChats);
  } catch (err) {
    console.error('Fetch Recent Chats Error:', err);
    res.status(500).json({ error: 'Failed to fetch recent chats' });
  }
});

app.get('/api/messages/:otherUserId', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { otherUserId } = req.params;

    // IMPORTANT: Only find an existing room — never create one on a GET.
    // Creating a room on read caused empty users to appear in Recent Chats.
    const rooms = await prisma.room.findMany({
      where: {
        type: 'DIRECT',
        AND: [
          { participants: { some: { userId } } },
          { participants: { some: { userId: otherUserId } } }
        ]
      },
      include: { participants: true }
    });

    const directRoom = rooms.find(r => r.participants.length === 2);
    if (!directRoom) {
      return res.json([]); // No conversation yet — return empty, don't create a room
    }

    const messages = await prisma.message.findMany({
      where: { roomId: directRoom.id },
      orderBy: { createdAt: 'asc' },
      take: 100,
      include: {
        sender: { select: { id: true, username: true } },
        deliveryStatuses: true
      }
    });

    res.json(messages);
  } catch (err) {
    console.error('Fetch Messages Error:', err);
    res.status(500).json({ error: 'Failed to fetch messages' });
  }
});

// --- Group Room Endpoints ---
app.post('/api/rooms/group', authenticateToken, async (req, res) => {
  try {
    const { name, memberIds } = req.body;
    const ownerId = req.user.userId;

    if (!name || !memberIds || !Array.isArray(memberIds)) {
      return res.status(400).json({ error: 'Missing name or memberIds array' });
    }

    // Combine owner + members, deduplicate
    const allMemberIds = [...new Set([ownerId, ...memberIds])];

    const room = await prisma.room.create({
      data: {
        name,
        type: 'GROUP',
        participants: {
          create: allMemberIds.map(uid => ({
            userId: uid,
            role: uid === ownerId ? 'OWNER' : 'MEMBER'
          }))
        }
      },
      include: {
        participants: {
          include: { user: { select: { id: true, username: true, avatarUrl: true } } }
        }
      }
    });

    res.status(201).json(room);
  } catch (err) {
    console.error('Create Group Room Error:', err);
    res.status(500).json({ error: 'Failed to create group room' });
  }
});

app.get('/api/rooms/group', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;

    const rooms = await prisma.room.findMany({
      where: {
        type: 'GROUP',
        participants: { some: { userId } }
      },
      include: {
        participants: {
          include: { user: { select: { id: true, username: true, avatarUrl: true } } }
        },
        messages: { orderBy: { createdAt: 'desc' }, take: 1 }
      },
      orderBy: { createdAt: 'desc' }
    });

    res.json(rooms);
  } catch (err) {
    console.error('List Group Rooms Error:', err);
    res.status(500).json({ error: 'Failed to list group rooms' });
  }
});

app.get('/api/rooms/:roomId/messages', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { roomId } = req.params;
    const { cursor, limit = 50 } = req.query;

    // Verify user is a participant
    const participant = await prisma.participant.findUnique({
      where: { userId_roomId: { userId, roomId } }
    });
    if (!participant) return res.status(403).json({ error: 'Not a member of this room' });

    const messages = await prisma.message.findMany({
      where: { roomId },
      orderBy: { createdAt: 'asc' },
      take: parseInt(limit),
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      include: {
        sender: { select: { id: true, username: true, avatarUrl: true } }
      }
    });

    res.json(messages);
  } catch (err) {
    console.error('Fetch Room Messages Error:', err);
    res.status(500).json({ error: 'Failed to fetch room messages' });
  }
});

app.post('/api/rooms/:roomId/join', authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { roomId } = req.params;

    const room = await prisma.room.findUnique({ where: { id: roomId } });
    if (!room || room.type !== 'GROUP') {
      return res.status(404).json({ error: 'Group room not found' });
    }

    await prisma.participant.upsert({
      where: { userId_roomId: { userId, roomId } },
      update: {},
      create: { userId, roomId, role: 'MEMBER' }
    });

    res.json({ success: true });
  } catch (err) {
    console.error('Join Room Error:', err);
    res.status(500).json({ error: 'Failed to join room' });
  }
});

// --- Server-side Code Highlighting (used server-side for group rooms only) ---
function processCodeBlocks(content) {
  if (!content || typeof content !== 'string') return content || '';
  const codeBlockRegex = /\[(\w+)\]\n?([\s\S]*?)\n?\[\/\1\]/g;
  return content.replace(codeBlockRegex, (match, lang, code) => {
    try {
      const language = lang && hljs.getLanguage(lang) ? lang : 'plaintext';
      const highlighted = hljs.highlight(code, { language }).value;
      return `<pre><code class="hljs language-${language}">${highlighted}</code></pre>`;
    } catch (e) {
      return match;
    }
  });
}

// --- Contest Room Endpoint (Redis-backed ephemeral rooms) ---
app.post('/api/rooms/contest', authenticateToken, async (req, res) => {
  try {
    const { name, pinnedProblemUrl, ttlHours } = req.body;
    const ownerId = req.user.userId;
    const roomId = `contest-${Math.random().toString(36).substring(2, 9)}`;
    const parsedHours = parseInt(ttlHours, 10);
    const safeHours = isNaN(parsedHours) ? 2 : parsedHours;
    const ttlSeconds = safeHours * 3600;
    
    const metaPayload = JSON.stringify({
      name: name || 'Unnamed Room',
      pinnedProblemUrl: pinnedProblemUrl || '',
      ownerId,
      type: 'CONTEST'
    });

    await redis.set(`room:${roomId}:meta`, metaPayload, { EX: ttlSeconds });

    res.status(201).json({ 
      roomId, 
      message: 'Contest room created successfully',
      expiresAt: new Date(Date.now() + (ttlSeconds * 1000)).toISOString()
    });
  } catch (err) {
    console.error('Room Creation Error:', err);
    res.status(500).json({ error: 'Failed to create room' });
  }
});

async function startSystem() {
  await redis.connect();
  await producer.connect();
  await consumer.connect();
  
  await consumer.subscribe({ topic: 'chat-messages', fromBeginning: false });

  // --- Kafka Consumer: The Router ---
  await consumer.run({
    eachMessage: async ({ topic, partition, message }) => {
      const payload = JSON.parse(message.value.toString());
      
      // Handle Status Updates (Distributed Routing)
      if (payload.type === 'status_update') {
        if (io.sockets.adapter.rooms.has(payload.targetUserId)) {
          io.to(payload.targetUserId).emit('message_status_update', payload);
        }
        return;
      }

      // Handle Group Room Messages — broadcast to the room
      if (payload.isGroupMessage) {
        io.to(payload.roomId).emit('new_message', payload);
        return;
      }

      // Handle Direct Messages
      if (io.sockets.adapter.rooms.has(payload.recipientId)) {
        io.to(payload.recipientId).emit('new_message', payload);
        
        // Update DB status to DELIVERED
        await prisma.messageDelivery.upsert({
          where: { messageId_userId: { messageId: payload.id, userId: payload.recipientId } },
          update: { status: 'DELIVERED' },
          create: { messageId: payload.id, userId: payload.recipientId, status: 'DELIVERED' }
        });

        // Broadcast DELIVERED status update back to sender
        await producer.send({
          topic: 'chat-messages',
          messages: [{ value: JSON.stringify({
            type: 'status_update',
            messageId: payload.id,
            status: 'DELIVERED',
            roomId: payload.roomId,
            senderId: payload.senderId,
            recipientId: payload.recipientId,
            targetUserId: payload.senderId
          }) }]
        });
      }

      // Route back to the sender
      if (io.sockets.adapter.rooms.has(payload.senderId)) {
        io.to(payload.senderId).emit('new_message', payload);
      }
    },
  });

  // --- Socket.IO: The Edge ---
  io.on('connection', async (socket) => {
    // Verify JWT on socket connection
    const token = socket.handshake.auth.token;
    if (!token) return socket.disconnect();

    let userId;
    try {
      const payload = jwt.verify(token, JWT_SECRET);
      userId = payload.userId;
    } catch (err) {
      return socket.disconnect();
    }

    socket.join(userId); 
    await redis.set(`user:${userId}:server`, SERVER_ID);
    await redis.set(`user:${userId}:status`, 'online');
    console.log(`User ${userId} connected to ${SERVER_ID}`);

    // Allow user to join group rooms they're a member of
    socket.on('join_room', async (data) => {
      const { roomId } = data;
      try {
        const participant = await prisma.participant.findUnique({
          where: { userId_roomId: { userId, roomId } }
        });
        if (participant) {
          socket.join(roomId);
          console.log(`User ${userId} joined room ${roomId}`);
        }
      } catch (err) {
        console.error('join_room error:', err);
      }
    });

    socket.on('send_message', async (data) => {
      // content is already client-highlighted (for DMs: E2EE-encrypted; for groups: plaintext highlighted)
      const { content, recipientId, roomId, isGroupMessage } = data;

      let dbRoomId = roomId;
      let processedContent = content;

      if (isGroupMessage) {
        // Server applies syntax highlighting to group messages
        processedContent = processCodeBlocks(content);
        dbRoomId = roomId;
      } else {
        // DM: content is client-side highlighted plaintext (E2EE disabled)
        // Room is created here (on first actual message send)
        if (roomId === 'direct-message') {
          const room = await getOrCreateDirectRoom(userId, recipientId);
          dbRoomId = room.id;
        }
      }

      const dbMessage = await prisma.message.create({
        data: {
          content: processedContent,
          roomId: dbRoomId,
          senderId: userId
        },
        include: { sender: { select: { id: true, username: true } } }
      });

      if (!isGroupMessage) {
        // Initialize Delivery Status: check Redis for recipient online state
        const recipientStatus = await redis.get(`user:${recipientId}:status`);
        const initialStatus = recipientStatus === 'online' ? 'DELIVERED' : 'SENT';

        await prisma.messageDelivery.create({
          data: {
            messageId: dbMessage.id,
            userId: recipientId,
            status: initialStatus
          }
        });

        await producer.send({
          topic: 'chat-messages',
          messages: [{ value: JSON.stringify({ 
            id: dbMessage.id,
            recipientId,
            roomId: dbRoomId,
            content: processedContent, 
            senderId: userId,
            createdAt: dbMessage.createdAt,
            deliveryStatuses: [{ status: initialStatus, userId: recipientId }]
          }) }],
        });
      } else {
        // Group message: broadcast to room via Kafka
        await producer.send({
          topic: 'chat-messages',
          messages: [{ value: JSON.stringify({
            id: dbMessage.id,
            roomId: dbRoomId,
            content: processedContent,
            senderId: userId,
            senderUsername: dbMessage.sender.username,
            createdAt: dbMessage.createdAt,
            isGroupMessage: true
          }) }]
        });
      }
    });

    socket.on('mark_read', async (data) => {
      try {
        // IMPORTANT: Only find existing room — never create one here.
        // Creating a room on mark_read caused empty users to appear in Recent Chats.
        const rooms = await prisma.room.findMany({
          where: {
            type: 'DIRECT',
            AND: [
              { participants: { some: { userId } } },
              { participants: { some: { userId: data.otherUserId } } }
            ]
          },
          include: { participants: true }
        });
        const room = rooms.find(r => r.participants.length === 2);
        if (!room) return; // No room = no messages = nothing to mark

        await prisma.messageDelivery.updateMany({
          where: {
            userId: userId,
            message: { roomId: room.id, senderId: data.otherUserId },
            status: { not: 'READ' }
          },
          data: { status: 'READ' }
        });

        await producer.send({
          topic: 'chat-messages',
          messages: [{ value: JSON.stringify({
            type: 'status_update',
            status: 'READ',
            roomId: room.id,
            senderId: data.otherUserId,
            recipientId: userId,
            targetUserId: data.otherUserId
          }) }]
        });
      } catch (err) {
        console.error('Mark read error:', err);
      }
    });

    socket.on('disconnect', async () => {
      await redis.del(`user:${userId}:server`);
      await redis.set(`user:${userId}:status`, 'offline');
      console.log(`User ${userId} disconnected`);
    });
  });

  httpServer.listen(3000, () => {
    console.log(`🚀 DevRoom Node [${SERVER_ID}] running on port 3000`);
  });
}

startSystem().catch(console.error);