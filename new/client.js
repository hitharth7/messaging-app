const { io } = require('socket.io-client');
const SERVER_URL = 'http://localhost:3000';

// Simulate User A (The Sender)
const sender = io(SERVER_URL, {
  auth: { userId: 'user-alice-123' }
});

// Simulate User B (The Receiver)
const receiver = io(SERVER_URL, {
  auth: { userId: 'user-bob-456' }
});

// When User B receives a message, log it and exit
receiver.on('new_message', (payload) => {
  console.log('\n✅ SUCCESS: Message routed through Kafka and received by User B!');
  console.log('Payload:', payload);
  
  // Close connections to end the script
  sender.disconnect();
  receiver.disconnect();
  process.exit(0);
});

// Wait a second for connections to establish, then send a message from User A
setTimeout(() => {
  console.log('\n📤 User A is sending a message to User B...');
  sender.emit('send_message', {
    recipientId: 'user-bob-456',
    roomId: 'room-789',
    content: 'I keep getting TLE on the N-Queens problem. Is my backtracking logic right?\n\n```cpp\nvoid solve(int col, vector<string>& board, vector<vector<string>>& ans, int n) {\n    if (col == n) {\n        ans.push_back(board);\n        return;\n    }\n    for (int row = 0; row < n; row++) {\n        if (isSafe(row, col, board, n)) {\n            board[row][col] = \'Q\';\n            solve(col + 1, board, ans, n);\n            board[row][col] = \'.\';\n        }\n    }\n}\n```'
  });
}, 1000);