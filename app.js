import safeStorage from './js/core/storage.js';
import './js/ui/admin.js';
import { initMobileSidebar } from './js/ui/sidebar.js';
import { pieceSVG, pieceUnicode } from './js/chess/pieces.js';
import { openings } from './js/chess/openings.js';

/**
 * Gambit offers — when the bot plays a gambit move, show Accept/Decline.
 * Key = move sequence before the gambit move (space-separated SAN).
 * gambitMove = the SAN move the bot just played that constitutes the gambit offer.
 * declineMoves = non-gambit alternatives the bot can play instead if declined.
 */
const GAMBIT_OFFERS = {
    'e4 e5':                     { gambitMove: 'f4',  name: "King's Gambit",          desc: 'White offers the f‑pawn for a rapid kingside attack',           declineMoves: ['Nf3','Bc4','Nc3','d4'] },
    'd4 d5':                     { gambitMove: 'c4',  name: "Queen's Gambit",         desc: 'White offers the c‑pawn to dominate the center',                declineMoves: ['Nf3','Bf4','e3','Nc3'] },
    'e4 e5 Nf3 Nc6 Bc4 Bc5':     { gambitMove: 'b4',  name: "Evans Gambit",           desc: 'White sacrifices a pawn for lightning‑fast development',         declineMoves: ['O-O','d3','Nc3','c3'] },
    'e4 e5 Nf3 Nc6 d4 exd4':     { gambitMove: 'c3',  name: "Danish Gambit",          desc: 'White offers another pawn to rip open the centre',               declineMoves: ['Nxd4','Bc4','Qxd4'] },
    'd4 Nf6 c4':                 { gambitMove: 'e5',  name: "Budapest Gambit",        desc: 'Black strikes back immediately with a pawn sacrifice',           declineMoves: ['d5','e3','Nf3','e6'] },
    'd4 d5 c4':                  { gambitMove: 'e5',  name: "Albin Counter‑Gambit",   desc: 'Black counters the Queen\'s Gambit with a sharp pawn offer',     declineMoves: ['e3','Nf3','Nc3','e6'] },
    'd4':                        { gambitMove: 'e5',  name: "Englund Gambit",         desc: 'Black offers the e‑pawn to lure the queen out early',            declineMoves: ['Nf3','c4','e3','Bf4'] },
    'e4 e5 Nc3 Nf6':             { gambitMove: 'f4',  name: "Vienna Gambit",          desc: 'White offers the f‑pawn for kingside attacking chances',         declineMoves: ['Bc4','Nf3','g3','d3'] },
};

// Track whether the current gambit was already declined to prevent loops
let _gambitDeclinedThisMove = false;

// ===== TESTER RATING CALIBRATION =====
// Fixed search depth for every position the Tester analyses. The curve below was
// fitted at exactly this depth, so the numbers the app produces are comparable to
// the ones the curve was trained on. Changing this invalidates the curve.
const TESTER_DEPTH = 12;
const EVAL_CAP = 1000;                 // mate scores collapse to this many centipawns
const RATING_HISTORY_GAMES = 20;       // games averaged into the estimate
const TESTER_OPENING_PLIES = 8;        // theory, not skill — excluded from the average
// Between-game reliability of the per-game point-loss figure (from split-half analysis).
// It is what stops the band from collapsing to zero as games accumulate.
const RATING_CURVE_RELIABILITY = 0.6;
// Mean expected-point loss per move (lower is better) -> estimated rating.
// Heuristic anchors from move-quality distributions, not a fitted model; the
// residual band below is deliberately wide to reflect that.
const RATING_CURVE = [
    [0.015, 2300],
    [0.025, 2050],
    [0.035, 1800],
    [0.050, 1550],
    [0.070, 1320],
    [0.100, 1100],
    [0.140, 900],
    [0.200, 700],
    [0.300, 500]
];
// Residual spread of a single game around that curve, in Elo. Drives the +- band.
const RATING_CURVE_RESID_SD = 110;

/** Returns gambit info if the given move sequence ends with a known gambit offer */
function detectGambitOffer(movesArray) {
    if (movesArray.length < 1) return null;
    const lastMove = movesArray[movesArray.length - 1];
    const prefix = movesArray.slice(0, -1).join(' ');
    const entry = GAMBIT_OFFERS[prefix];
    if (entry && entry.gambitMove === lastMove) {
        return { ...entry, prefix };
    }
    
    return null;
}

/**
 * Wraps an NNUE engine instance to expose Worker-compatible API
 * (addEventListener/removeEventListener/postMessage/terminate)
 */
class NNUEWorkerAdapter {
    constructor(engine) {
        this._engine = engine;
        this._listeners = new Map(); // original callback -> wrapped callback
    }
    postMessage(msg) {
        this._engine.postMessage(msg);
    }
    addEventListener(type, handler) {
        if (type === 'message') {
            const wrapped = (line) => handler({ data: line });
            this._listeners.set(handler, wrapped);
            this._engine.addMessageListener(wrapped);
        }
    }
    removeEventListener(type, handler) {
        if (type === 'message') {
            const wrapped = this._listeners.get(handler);
            if (wrapped) {
                this._engine.removeMessageListener(wrapped);
                this._listeners.delete(handler);
            }
        }
    }
    terminate() {
        this._engine.terminate();
        this._listeners.clear();
    }
}

/**
 * WebSocket client for Reckless chess engine bridge.
 * Matches the Worker API (postMessage/addEventListener/removeEventListener/terminate)
 * so it can replace Stockfish transparently.
 */
class RecklessClient {
    constructor() {
        this._ws = null;
        this._listeners = new Map();
        this._queue = [];
        this._ready = false;
        this._closed = false;
    }

    connect(url) {
        return new Promise((resolve, reject) => {
            if (this._ws) {
                resolve();
                return;
            }
            try {
                const ws = new WebSocket(url || 'ws://localhost:9001');
                ws.onopen = () => {
                    this._ws = ws;
                    this._ready = true;
                    // Flush queued messages
                    for (const msg of this._queue) {
                        ws.send(msg);
                    }
                    this._queue = [];
                    resolve();
                };
                ws.onmessage = (event) => {
                    const line = event.data;
                    for (const handler of this._listeners.values()) {
                        handler({ data: line });
                    }
                };
                ws.onerror = (err) => {
                    console.error('❌ Reckless WebSocket error:', err);
                    reject(err);
                };
                ws.onclose = () => {
                    this._ready = false;
                    this._closed = true;
                };
            } catch (e) {
                reject(e);
            }
        });
    }

    postMessage(msg) {
        if (this._ready && this._ws) {
            this._ws.send(msg);
        } else {
            this._queue.push(msg);
        }
    }

    addEventListener(type, handler) {
        if (type === 'message') {
            const wrapped = (event) => handler(event);
            this._listeners.set(handler, wrapped);
        }
    }

    removeEventListener(type, handler) {
        if (type === 'message') {
            this._listeners.delete(handler);
        }
    }

    terminate() {
        this._closed = true;
        this._ready = false;
        if (this._ws) {
            this._ws.close();
            this._ws = null;
        }
        this._listeners.clear();
        this._queue = [];
    }
}

class ChessGame {
    constructor() {
        if (typeof Chess === 'undefined') {
            console.error('❌ Chess.js library not loaded! Check CDN script in index.html');
            alert('Chess.js library failed to load. Please check your internet connection and reload.');
            return;
        }
        this.chess = new Chess();
        this.board = document.getElementById('chessboard');
        this.statusDisplay = document.getElementById('status');
        this.movesList = document.getElementById('movesList');
        this.selectedSquare = null;
        this.legalMoves = [];
        this.gameOver = false;
        this.moveAnalyses = [];
        this.lastMove = null;
        this.moveHistory = []; // Store all moves for analysis
        this.stockfishReady = false;
        
        // Player color — MUST be 'w' or 'b'; defaults to White
        this.playerColor = 'w';
        this.currentTurn = null; // 'player' or 'bot' — set when game starts
        
        // Timer variables
        this.timerMode = null; // 'bullet', 'blitz', or 'rapid'
        
        // Bot selection
        this.selectedBot = null; // 'god' or 'mrstong' or 'tester' or 'mrleung'
        
        // Tester reminder system - check every 6 months
        this.lastTesterReminder = safeStorage.get('lastTesterReminder', null);
        this.estimatedTesterELO = safeStorage.getInt('testerEstimatedELO', 2000);
        this.userCurrentELO = safeStorage.getInt('userELO', 1200);
        
        // Rating estimation data for The Tester
        this.ratingData = {
            moveCount: 0,
            totalCentipawnLoss: 0,
            totalPointLoss: 0,
            blunders: 0,
            mistakes: 0,
            inaccuracies: 0,
            bestMoves: 0,
            goodMoves: 0,
            brilliantMoves: 0,
            accuracy: 0
        };
        
        // Analysis mode state
        this.analysisMode = false;
        this.currentMoveIndex = -1;
        this.evaluations = [];
        this.annotations = [];
        this.isPlaying = false;
        
        // Board state
        this.boardFlipped = false;
        this.currentPieceStyle = 'cburnett';
        this.pendingPromotion = null;
        
        // Online multiplayer state
        this.isOnlineGame = false;
        this.onlineGameId = null;
        this.onlineGameRef = null;
        this.onlineOpponent = null;
        this.pendingDrawOffer = false;
        this.onlineListeners = []; // Firebase listener refs to clean up
        this._isWaiting = false; // Are we currently waiting for an opponent?
        this.contemptValue = 24; // Stockfish Contempt: -100 (drawish) to +100 (aggressive)
        
        // Audio for chess sounds
        this.sounds = {
            move: new Audio('sounds/move.mp3'),
            capture: new Audio('sounds/capture.mp3'),
            check: new Audio('sounds/check.mp3'),
            checkmate: new Audio('sounds/checkmate.mp3'),
            illegal: new Audio('sounds/illegal.mp3'),
            promote: new Audio('sounds/promote.mp3')
        };
        // Preload sounds (silently fail if files don't exist)
        try {
            Object.values(this.sounds).forEach(sound => sound.load());
        } catch (e) {
            // Sounds are optional, game works without them
        }
        
        this.audioContext = null;
        
        // Sound effect method
        this.playSound = function(move) {
            try {
                let sound;
                if (move.captured) {
                    sound = this.sounds.capture;
                } else if (this.chess.in_check()) {
                    sound = this.sounds.check;
                    sound.volume = 0.9;
                } else {
                    sound = this.sounds.move;
                }
                sound.volume = sound.volume || 1.0;
                sound.currentTime = 0;
                sound.play().catch(() => {
                    // Silent fail if sound can't play (browser policy)
                });
            } catch (e) {
                // Silent fail if sound file doesn't exist
            }
        }.bind(this);
        
        // Ensure AudioContext is ready for playback (called during user gestures)
        this.ensureAudioContext = function() {
            try {
                if (!this.audioContext) {
                    this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
                }
                if (this.audioContext.state === 'suspended') {
                    this.audioContext.resume();
                }
            } catch (e) {
                // AudioContext not available; HTMLAudioElement fallback handles playback
            }
        }.bind(this);
        
        // Chess pieces (imported from js/chess/pieces.js)
        this.pieceSVG = pieceSVG;
        this.pieceUnicode = pieceUnicode;
        
        this.stockfish = null;
        this.lczero = null;         // LCZero MCTS neural engine
        this.lczeroReady = false;
        this._initEngineAsync();
        this.analysisEngine = null; // Will initialize only when needed
        this.analyzer = null;
        this._isImportedGame = false;
        
        // Search-state guards
        this._botThinking = false;
        this._winProbBusy = false;
        this._analysisEngineInit = null;
        this._lastMateIn = null;
        // Council Mode (Grandmaster Council)
        this.councilMode = false;
        this._councilResults = null;
        this._councilMove = null;
        
        this.init();
    }

    // Chat functionality
    addChatMessage(message, type = 'bot') {
        const chatMessages = document.getElementById('chatMessages');
        if (!chatMessages) return;
        
        const messageDiv = document.createElement('div');
        messageDiv.className = `chat-message ${type}`;
        messageDiv.textContent = message;
        chatMessages.appendChild(messageDiv);
        chatMessages.scrollTop = chatMessages.scrollHeight;
    }
    
    addBotMessage(message) {
        // Deduplicate: don't send the same message twice in a row
        if (this._lastBotMessage === message) return;
        this._lastBotMessage = message;
        this.addChatMessage(message, 'bot');
    }

    addPlayerMessage(message) {
        this.addChatMessage(message, 'player');
    }

    // Helper method to get random response from array
    getRandomResponse(responses) {
        return responses[Math.floor(Math.random() * responses.length)];
    }
    
    // Check if message contains any of the keywords
    messageContains(msg, keywords) {
        return keywords.some(keyword => msg.includes(keyword));
    }
    
    getBotResponse(playerMessage) {
        const msg = playerMessage.toLowerCase();
        
        // Mrs. Tong has her own teacher-style responses
        if (this.selectedBot === 'mrstong') {
            return this.getMrsTongResponse(msg);
        }
        
        // Mr Leung always responds with wrong math
        if (this.selectedBot === 'mrleung') {
            return this.getMrLeungResponse();
        }
        
        // Tips requests - analyze current position
        if (this.messageContains(msg, ['tip', 'help', 'advice', 'what should i do'])) {
            return this.getSituationTip();
        }
        
        if (msg.includes('checkmate me')) {
            // PRANK MODE: Destroy the player's position
            setTimeout(() => {
                this.activateChaosMode();
            }, 1000);
            return "Bet. You think you can keep up with me? *cracks digital knuckles*";
        }
        
        // Opening questions
        if (this.messageContains(msg, ['opening', 'start'])) {
            return this.getRandomResponse([
                "I've studied every opening for millennia. Try the Ruy Lopez - if you dare.",
                "The Sicilian is sharp, like my wit. The French is solid, like my throne.",
                "Beginners play e4. Masters play d4. I play whatever I wish.",
                "There are 20 possible first moves. Only 2 are respectable. Good luck picking one."
            ]);
        }
        
        // Complaining about difficulty
        if (this.messageContains(msg, ['hard', 'too strong', 'impossible'])) {
            return this.getRandomResponse([
                "I'm literally playing at my full strength. You asked for this.",
                "Perhaps chess isn't for you. Have you tried tic-tac-toe?",
                "The pain you feel is called 'learning'. Embrace it.",
                "I've been perfecting this game for eons. You've been playing for minutes."
            ]);
        }
        
        // Taunts
        if (this.messageContains(msg, ['stupid', 'dumb', 'bad', 'idiot','fuck'])) {
            return this.getRandomResponse([
                "Stupid? I'm rated 9000+. What's your excuse?",
                "Careful, mortal. Insulting a god rarely ends well.",
                "I'll let my moves do the talking. Spoiler: they speak checkmate.",
                "Your insults are as weak as your opening. Pathetic."
            ]);
        }
        
        // Greetings
        if (this.messageContains(msg, ['hello', 'hi', 'hey'])) {
            return this.getRandomResponse([
                "Ah, you've decided to grace me with your presence. How delightful.",
                "Greetings, mere mortal. Prepare to be enlightened.",
                "Hello. I hope you brought your A-game. You'll need it.",
                "Welcome to your doom. I mean... welcome to chess!"
            ]);
        }
        
        // Resignation
        if (this.messageContains(msg, ['give up', 'resign', 'quit'])) {
            return this.getRandomResponse([
                "Giving up already? We've barely begun. But by all means, surrender.",
                "The coward's way out. How predictable.",
                "I respect those who fight to the end. You are not one of them.",
                "Resignation is the admission of defeat. But you knew that already."
            ]);
        }
        
        // General responses
        return this.getRandomResponse([
            "Interesting. Now make your move.",
            "Fascinating. Your confidence amuses me.",
            "I've heard better from a chess novice. But do continue.",
            "Bold words for someone in your position.",
            "We'll see if your moves match your mouth.",
            "Focus on the board, mortal. Words won't save you.",
            "Every move you make teaches me more about your weakness.",
            "The board doesn't lie. And right now, it's screaming your defeat."
        ]);
    }

    getMrsTongResponse(msg) {
        // Tips requests
        if (msg.includes('tip') || msg.includes('help') || msg.includes('advice') || msg.includes('what should i do')) {
            return this.getSituationTip();
        }
        
        // Opening questions
        if (msg.includes('opening') || msg.includes('start')) {
            const openings = [
                "Great question! Didn't I teach you this already in English Class?",
                "For beginners, only our lord -- Jesus can save you.",
                "Boysa, the key is to listen carefully in English Class, but you didn't.",
                "Bear in mind... Jesus is lord."
            ];
            return openings[Math.floor(Math.random() * openings.length)];
        }
        
        // Complaining about difficulty
        if (msg.includes('hard') || msg.includes('too strong') || msg.includes('impossible')) {
            const complaints = [
                "Chess is challenging, but that's why I win.",
                "Don't worry - every master was once a beginner. Call your parents to write a letter to save you",
                "The struggle means you're trash. Bear in mind that I won't spare you.",
                "It feels hard now, but with practice, you'll see no improvement. I'm here to teach you modals!"
            ];
            return complaints[Math.floor(Math.random() * complaints.length)];
        }
        
        // Taunts or frustration
        if (msg.includes('stupid') || msg.includes('dumb') || msg.includes('bad') || msg.includes('idiot')) {
            const taunts = [
                "Now, now! Where is the time marker?",
                "I understand frustration, but you still didn't finish English Ex 13!",
                "Every grandmaster makes mistakes. What matters is learning passive voice.",
                "Don't say that! You're here to learn, and you still don't knwo what past-perfect tense is."
            ];
            return taunts[Math.floor(Math.random() * taunts.length)];
        }
        
        // Greetings
        if (msg.includes('hello') || msg.includes('hi') || msg.includes('hey')) {
            const greetings = [
                "Hello, victim... I mean student! Ready for a fun game? Remember to pass GE or I won't play chess again!",
                "Hi there! I'm excited to play with you. Bear in mind that you should use the to-infinitive!",
                "Hello! I'm Mrs. Tong, and I'm here to help you destroy you... I mean improve you. Don't be afraid to ask questions!",
                "Welcome! Let's enjoy a nice game of chess together. I'll do my best to teach you about Jesus!"
            ];
            return greetings[Math.floor(Math.random() * greetings.length)];
        }
        

        
        // Praise for good play
        if (msg.includes('good') || msg.includes('nice') || msg.includes('great')) {
            const praise = [
                "Thank you! You're getting destroyed. Keep up the good work!",
                "I appreciate that! Boys...look at him... he's getting destroyed.",
                "That's so kind! I'm proud of how you're getting clapped by an English teacher.",
                "Thank you, dear! Remember, you're not even passing CE!"
            ];
            return praise[Math.floor(Math.random() * praise.length)];
        }
        
        // General encouraging responses
        const responses = [
            "That's interesting! Now, let's focus on Robin Hood. What do you think?",
            "*Yawns* Chess is such a boring game. What aspect of reported speech would you like to work on?",
            "BEAR IN MIND...Every move is a learning opportunity. Don't rush - think it through!",
            "You're asking great questions... actually no you're not! That shows you really wanna do more copybooks.",
            "Remember the basics of grammar",
            "I'm here to help you miserable. Feel free to ask me anything about Little John!",
            "English is more important than chess. Boys, remember the learn more about past-continous tense",
            "You're doing wonderfully! Keep that positive attitude and you'll see 100 marks in GE."
        ];
        
        return responses[Math.floor(Math.random() * responses.length)];
    }

    // Mr Leung — always responds with wrong math equations
    getMrLeungResponse() {
        const wrongMath = [
            "pi = 4.14",
            "17*8 = (18*7)",
            "2 + 2 = 5",
            "sqrt(144) = 11",
            "9 * 7 = 64",
            "15 + 10 = 20",
            "100 / 5 = 25... wait no that's right. I mean 100 / 5 = 15",
            "sin(90°) = 0.99",
            "3^3 = 9",
            "0.1 + 0.2 = 0.30000000000000004... OK that one's actually correct",
            "e = 2.5",
            "1 + 1 = 3, for sufficiently large values of 1",
            "cos(0) = 0.9998477",
            "log(100) = 3",
            "pi = 4.14",
            "17*8 = (18*7)",
            "The square root of 2 is 1.5",
            "6! = 120"
        ];
        return wrongMath[Math.floor(Math.random() * wrongMath.length)];
    }

    getSituationTip() {
        const moveCount = this.chess.history().length;
        const inCheck = this.chess.in_check();
        const turn = this.chess.turn();
        const isPlayerTurn = turn === this.playerColor;
        
        // Get player's pieces
        const board = this.chess.board();
        const playerPieces = [];
        let kingOnOriginalSquare = false;
        let kingsideRookOnOriginal = false;
        
        for (let row = 0; row < 8; row++) {
            for (let col = 0; col < 8; col++) {
                const piece = board[row][col];
                if (piece && piece.color === this.playerColor) {
                    playerPieces.push(piece);
                    
                    // Check if king is still on starting square
                    if (piece.type === 'k') {
                        const originalRow = this.playerColor === 'w' ? 7 : 0;
                        if (row === originalRow && col === 4) {
                            kingOnOriginalSquare = true;
                        }
                    }
                    
                    // Check if kingside rook is on original square
                    if (piece.type === 'r') {
                        const originalRow = this.playerColor === 'w' ? 7 : 0;
                        if (row === originalRow && col === 7) {
                            kingsideRookOnOriginal = true;
                        }
                    }
                }
            }
        }
        
        const knights = playerPieces.filter(p => p.type === 'n');
        const bishops = playerPieces.filter(p => p.type === 'b');
        const pawns = playerPieces.filter(p => p.type === 'p');
        const queens = playerPieces.filter(p => p.type === 'q');
        const rooks = playerPieces.filter(p => p.type === 'r');
        
        const opponentPieces = [];
        for (let row = 0; row < 8; row++) {
            for (let col = 0; col < 8; col++) {
                const piece = board[row][col];
                if (piece && piece.color !== this.playerColor) {
                    opponentPieces.push(piece);
                }
            }
        }
        
        const _tipValues = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
        const materialOf = (pieces) => pieces.reduce((sum, p) => sum + (_tipValues[p.type] || 0), 0);
        const materialDiff = materialOf(playerPieces) - materialOf(opponentPieces);
        
        // Early game tips (moves 1-10)
        if (moveCount < 20) {
            // Check if king is still in center and can castle
            if (kingOnOriginalSquare && kingsideRookOnOriginal && moveCount > 8) {
                return "Your king is still in the center. Castle soon, or you'll regret it. Trust me on this one.";
            }
            
            // Check if pieces are developed
            const developedPieces = playerPieces.filter(p => {
                const startRow = this.playerColor === 'w' ? 7 : 0;
                // Count pieces not on back rank
                return p.type !== 'p';
            }).length;
            
            if (knights.length > 0 && moveCount < 10) {
                return "Get your knights out! They belong in the center, not lounging on the back rank.";
            }
            
            return "Control the center. Develop your pieces. Castle. The basics, but apparently they need repeating.";
        }
        
        // Mid game tips (moves 10-30)
        if (moveCount < 60) {
            // Check for check
            if (inCheck && isPlayerTurn) {
                return "You're in check! Deal with it first. Then we can learn about modals.";
            }
            
            // Material advantage/disadvantage
            if (materialDiff < -1) {
                return "You're down material. Either play aggressively to complicate, or accept your fate with Jesus.";
            }
            
            if (materialDiff > 1) {
                return "You're up material! Simplify the position. Trade pieces, not pawns. Don't blunder this away.";
            }
            
            // Look for tactics
            return "Look for tactics. Forks, pins, skewers. They're there if you look. I can see them. Can you? Well... you probably can't";
        }
        
        // End game tips (moves 30+)
        if (moveCount >= 60) {
            const playerPawns = playerPieces.filter(p => p.type === 'p').length;
            const opponentPawns = opponentPieces.filter(p => p.type === 'p').length;
            
            if (playerPawns > opponentPawns) {
                return "You have more pawns. Push them! Create a passed pawn and promote it. It's not rocket science.";
            } else if (playerPawns < opponentPawns) {
                return "Defend carefully. Look for counterplay. Don't just wait to lose - fight back!";
            } else {
                return "Equal pawns. Activate your king! In the endgame, the king is a fighting piece.";
            }
        }
        
        // Default tips based on position
        const tips = [
            "Every move should improve your position. Ask yourself: what's my worst piece?",
            "Don't just attack. Defend. Prophylaxis wins games. Prevent my threats before they happen.",
            "Look at ALL my threats. Then deal with the most dangerous one.",
            "Pawn structure matters. Don't create weaknesses you'll regret later.",
            "The best piece is the one that's not doing anything. Find it and activate it.",
            "Think about what I want to do. Then stop me. Simple, really."
        ];
        
        return tips[Math.floor(Math.random() * tips.length)];
    }

    activateChaosMode() {
        // WARNING: This destroys the game as a prank!
        const board = this.chess.board();
        
        // Clear the board
        this.chess.clear();
        
        // Place player's remaining pieces as pawns on random squares (weak)
        const playerColor = this.playerColor;
        const botColor = playerColor === 'w' ? 'b' : 'w';
        
        // Give player ONLY 1 king (no pawns, nothing else)
        const playerKingSquare = playerColor === 'w' ? 'e5' : 'e4';
        this.chess.put({ type: 'k', color: playerColor }, playerKingSquare);
        
        // Give THE ONE ABOVE ALL an absurd army
        // 8 queens
        const botQueens = playerColor === 'w' ?
            ['a1', 'b1', 'c1', 'd1', 'e1', 'f1', 'g1', 'h1'] :
            ['a8', 'b8', 'c8', 'd8', 'e8', 'f8', 'g8', 'h8'];
        
        botQueens.forEach(sq => {
            this.chess.put({ type: 'q', color: botColor }, sq);
        });
        
        // 8 knights
        const botKnights = playerColor === 'w' ?
            ['a2', 'b2', 'c2', 'd2', 'e2', 'f2', 'g2', 'h2'] :
            ['a7', 'b7', 'c7', 'd7', 'e7', 'f7', 'g7', 'h7'];
        
        botKnights.forEach(sq => {
            this.chess.put({ type: 'n', color: botColor }, sq);
        });
        
        // 8 bishops
        const botBishops = playerColor === 'w' ?
            ['a3', 'b3', 'c3', 'd3', 'e3', 'f3', 'g3', 'h3'] :
            ['a6', 'b6', 'c6', 'd6', 'e6', 'f6', 'g6', 'h6'];
        
        botBishops.forEach(sq => {
            this.chess.put({ type: 'b', color: botColor }, sq);
        });
        
        // 8 rooks
        const botRooks = playerColor === 'w' ?
            ['a4', 'b4', 'c4', 'd4', 'e4', 'f4', 'g4', 'h4'] :
            ['a5', 'b5', 'c5', 'd5', 'e5', 'f5', 'g5', 'h5'];
        
        botRooks.forEach(sq => {
            this.chess.put({ type: 'r', color: botColor }, sq);
        });
        
        // Place bot's king safely
        const botKingSquare = playerColor === 'w' ? 'e1' : 'e8';
        this.chess.put({ type: 'k', color: botColor }, botKingSquare);
        

        
        // Build FEN manually to ensure correct turn
        const turn = playerColor;
        const castling = '-';
        const enPassant = '-';
        const halfmove = '0';
        const fullmove = '1';
        
        // Build the board FEN string (from rank 8 to rank 1)
        const fenRows = [];
        for (let row = 0; row < 8; row++) {
            let emptyCount = 0;
            let fenRow = '';
            for (let col = 0; col < 8; col++) {
                const piece = this.chess.board()[row][col];
                if (piece) {
                    if (emptyCount > 0) {
                        fenRow += emptyCount;
                        emptyCount = 0;
                    }
                    const pieceChar = piece.type;
                    fenRow += piece.color === 'w' ? pieceChar.toUpperCase() : pieceChar.toLowerCase();
                } else {
                    emptyCount++;
                }
            }
            if (emptyCount > 0) {
                fenRow += emptyCount;
            }
            fenRows.push(fenRow);
        }
        
        const customFEN = fenRows.join('/') + ` ${turn} ${castling} ${enPassant} ${halfmove} ${fullmove}`;
        
        // Load the custom FEN
        this.chess.load(customFEN);
        
        // Reset game state
        this.gameOver = false;
        this.gameStarted = true;
        this.selectedSquare = null;
        this.lastMove = null;
        this.moveHistory = [];
        
        // Render the destroyed board
        this.renderBoard();
        this.updateStatus();
        
        // Dramatic message
        this.addBotMessage("*The board trembles and reshapes* Behold, mortal! I have 8 QUEENS, 8 knights, 8 bishops, and 8 rooks! You have... pawns. Good luck. You'll need a miracle.");
        
        // Add more taunts
        setTimeout(() => {
            this.addBotMessage("This is what happens when you challenge a GOD. There is no escape now.");
        }, 2000);
        
        setTimeout(() => {
            this.addBotMessage("Even with this advantage, I'll still find the most elegant checkmate possible. Prepare to be humiliated.");
        }, 4000);
    }

    sendPlayerMessage() {
        const input = document.getElementById('chatInput');
        const message = input.value.trim();
        
        if (message) {
            this.addPlayerMessage(message);
            input.value = '';
            
            // Bot responds after a short delay
            setTimeout(() => {
                const response = this.getBotResponse(message);
                this.addBotMessage(response);
            }, 500 + Math.random() * 1000);
        }
    }

    detectOpening() {
        const moves = this.chess.history();
        const moveKey = moves.join(' ');
        
        // Openings database imported from js/chess/openings.js
        
        // Check for exact matches first
        if (openings[moveKey]) {
            return openings[moveKey];
        }
        
        // Check for partial matches (opening families)
        for (const [key, name] of Object.entries(openings)) {
            if (moveKey.startsWith(key)) {
                return name;
            }
        }
        
        return null;
    }

    calculateWinProbability(evalScore) {
        // Convert centipawn evaluation to win/draw/loss probabilities
        // Using a sigmoid-like function
        const evalForWhite = this.chess.turn() === 'w' ? evalScore : -evalScore;
        
        // Win probability increases with positive eval
        const whiteWinProb = 1 / (1 + Math.exp(-0.005 * evalForWhite));
        const whiteLossProb = 1 / (1 + Math.exp(0.005 * evalForWhite));
        
        // Draw probability is highest when eval is close to 0
        const drawProb = Math.exp(-Math.pow(evalForWhite, 2) / 50000);
        
        // Normalize to ensure they sum to 100%
        const total = whiteWinProb + drawProb + whiteLossProb;
        const whiteWin = Math.round((whiteWinProb / total) * 100);
        const draw = Math.round((drawProb / total) * 100);
        const whiteLoss = 100 - whiteWin - draw;
        
        // Convert to player's perspective
        let win, loss;
        if (this.playerColor === 'w') {
            // Player is white
            win = whiteWin;
            loss = whiteLoss;
        } else {
            // Player is black (flip the perspective)
            win = whiteLoss;
            loss = whiteWin;
        }
        
        return { win, draw, loss };
    }

    detectCheckmatePattern() {
        const moves = this.chess.history();
        const moveKey = moves.join(' ');
        
        // Common checkmate patterns (exact move sequences)
        const mates = {
            // Famous checkmates
            'e4 g5 d4 f6 Qh5#': 'Fool\'s Mate',
            'e4 e5 Qh5 Nc6 Bc4 Nf6 Qxf7#': 'Scholar\'s Mate',
            'e4 e5 Bc4 Nc6 Qh5 Nf6 Qxf7#': 'Scholar\'s Mate',
            'e4 e5 Qf3 Nc6 Bc4 Nd4 Qxf7#': 'Scholar\'s Mate',
            'e4 e5 Nf3 Nc6 Bc4 d6 Qf3 Bg4 Qxf7#': 'Scholar\'s Mate Variation',
            
            // Queen sacrifices
            'e4 e5 Nf3 Nc6 Bc4 Nf6 Ng5 d5 exd5 Nxd5 Nxf7 Kxf7 Qf3+ Ke6 Nc3#': 'Legal\'s Mate',
            'e4 e5 Nf3 Nc6 Bc4 Nd4 Nxe5 Qg5 Nxf7 Qxg2 Rf1 Qxe4+ Be2 Nf3#': 'Blackburne Shilling Mate',
            
            // Opera Mate
            'e4 e5 Nf3 d6 d4 Bg4 dxe5 Bxf3 Qxf3 dxe5 Bc4 Nf6 Qb3 Qe7 Nc3 c6 Bg5 Nbd7 O-O-O': 'Opera Mate Pattern',
        };
        
        // Check for exact match
        if (mates[moveKey]) {
            return mates[moveKey];
        }
        
        // Get the last move (the checkmating move)
        const lastMove = this.moveHistory[this.moveHistory.length - 1];
        if (!lastMove) return 'Checkmate';
        
        const matingMove = lastMove.move;
        const toSquare = matingMove.to;
        const piece = matingMove.piece;
        const captured = matingMove.captured;
        const fromSquare = matingMove.from;
        
        // Count moves for pattern detection
        const moveCount = moves.length;
        const totalMoves = this.moveHistory.length;
        
        // ✓ FIX: Use moveHistory (verbose objects) instead of history() (SAN strings)
        const verboseMoves = this.moveHistory.map(m => m.move);
        
        // ─── BOARD POSITION ANALYSIS ───
        const turn = this.chess.turn();
        const board = this.chess.board();
        let kingSquare = null;
        for (let r = 0; r < 8; r++) {
            for (let c = 0; c < 8; c++) {
                if (board[r][c] && board[r][c].type === 'k' && board[r][c].color === turn) {
                    kingSquare = String.fromCharCode(97 + c) + (8 - r);
                    break;
                }
            }
            if (kingSquare) break;
        }
        if (!kingSquare) return 'Checkmate';
        
        const kingFile = kingSquare[0];
        const kingRank = parseInt(kingSquare[1]);
        
        // Build set of squares the attacker can reach
        const tempChess = new Chess(this.chess.fen());
        const allAttackerMoves = tempChess.moves({ verbose: true });
        const attackedSquares = new Set();
        allAttackerMoves.forEach(m => attackedSquares.add(m.to));
        
        // Check key king position properties
        const isCorner = (kingSquare === 'a1' || kingSquare === 'a8' || kingSquare === 'h1' || kingSquare === 'h8');
        const isEdge = (kingFile === 'a' || kingFile === 'h' || kingRank === 1 || kingRank === 8);
        const isBackRank = (turn === 'w' && kingRank === 1) || (turn === 'b' && kingRank === 8);
        
        // Count friendly pieces adjacent to king (blocking escape squares)
        let blockingPieces = 0;
        for (let df = -1; df <= 1; df++) {
            for (let dr = -1; dr <= 1; dr++) {
                if (df === 0 && dr === 0) continue;
                const f = String.fromCharCode(kingFile.charCodeAt(0) + df);
                const r = kingRank + dr;
                if (f >= 'a' && f <= 'h' && r >= 1 && r <= 8) {
                    for (let br = 0; br < 8; br++) {
                        for (let bc = 0; bc < 8; bc++) {
                            if (board[br][bc] && board[br][bc].color === turn) {
                                const sqName = String.fromCharCode(97 + bc) + (8 - br);
                                if (sqName === f + r && board[br][bc].type !== 'k') {
                                    blockingPieces++;
                                }
                            }
                        }
                    }
                }
            }
        }
        
        // ========== FAMOUS CHECKMATE PATTERNS ==========
        
        // Smothered Mate: Knight delivers mate, king surrounded by own pieces
        if (piece === 'n' && isCorner && blockingPieces >= 2) {
            return 'Smothered Mate';
        }
        
        // Back Rank Mate: Rook/Queen on back rank, king blocked by own pawns
        if ((piece === 'r' || piece === 'q') && isBackRank && !captured && blockingPieces >= 1) {
            return 'Back Rank Mate';
        }
        
        // Kiss of Death: Queen adjacent to mated king
        if (piece === 'q') {
            const qFile = toSquare[0];
            const qRank = parseInt(toSquare[1]);
            const fileDiff = Math.abs(qFile.charCodeAt(0) - kingFile.charCodeAt(0));
            const rankDiff = Math.abs(qRank - kingRank);
            if (fileDiff <= 1 && rankDiff <= 1) {
                return 'Kiss of Death Mate';
            }
        }
        
        // Scholar's Mate: Early queen to f7/f2
        if (piece === 'q' && (toSquare === 'f7' || toSquare === 'f2') && moveCount <= 8) {
            return 'Scholar\'s Mate';
        }
        
        // Fool's Mate: Quickest mate
        if (piece === 'q' && (toSquare === 'h4' || toSquare === 'h5') && moveCount <= 4) {
            return 'Fool\'s Mate';
        }
        
        // Anastasia's Mate: Knight mates on edge, pieces block escape
        if (piece === 'n' && isEdge && !isCorner && blockingPieces >= 1) {
            return 'Anastasia\'s Mate';
        }
        
        // Arabian Mate: Rook mates in corner with knight support
        if (piece === 'r' && isCorner) {
            const knightsUsed = verboseMoves.filter(m => m.piece === 'n' && m.color !== turn).length;
            return knightsUsed >= 1 ? 'Arabian Mate' : 'Corner Rook Mate';
        }
        
        // Dovetail Mate: Queen cheeky diagonal mate, king blocked by own pieces
        if (piece === 'q' && isBackRank && blockingPieces >= 2) {
            const qFile = toSquare[0];
            const qRank = parseInt(toSquare[1]);
            if (Math.abs(qFile.charCodeAt(0) - kingFile.charCodeAt(0)) === 1 && 
                Math.abs(qRank - kingRank) === 1) {
                return 'Dovetail Mate';
            }
        }
        
        // Epaulette Mate: King blocked by own rooks on both sides
        if ((piece === 'q' || piece === 'r') && isBackRank) {
            const kingCol = kingFile.charCodeAt(0) - 97;
            let leftRook = false, rightRook = false;
            for (let br = 0; br < 8; br++) {
                for (let bc = 0; bc < 8; bc++) {
                    if (board[br][bc] && board[br][bc].type === 'r' && board[br][bc].color === turn) {
                        const sqName = String.fromCharCode(97 + bc) + (8 - br);
                        if (sqName[0] === String.fromCharCode(kingCol - 1 + 97) && sqName[1] === kingSquare[1]) leftRook = true;
                        if (sqName[0] === String.fromCharCode(kingCol + 1 + 97) && sqName[1] === kingSquare[1]) rightRook = true;
                    }
                }
            }
            if (leftRook && rightRook) return 'Epaulette Mate';
        }
        
        // Vukovic Mate: Queen with rook supporting on 7th rank
        if (piece === 'q') {
            const rooksUsed = verboseMoves.filter(m => m.piece === 'r' && m.color !== turn).length;
            if (rooksUsed >= 1) return 'Vukovic Mate';
        }
        
        // Morphy's Mate: Rook delivers mate on 7th rank
        if (piece === 'r' && (toSquare.includes('7') || toSquare.includes('2')) && !captured) {
            return 'Morphy\'s Mate';
        }
        
        // Greco's Mate: Bishop sacrifice on h7/h2
        if (piece === 'b' && (toSquare === 'h7' || toSquare === 'h2') && captured) {
            return 'Greco\'s Mate';
        }
        
        // Boden's Mate: Two bishops criss-cross
        if (piece === 'b') {
            const bishopMoves = verboseMoves.filter(m => m.piece === 'b' && m.color !== turn).length;
            return bishopMoves >= 2 ? 'Boden\'s Mate' : 'Bishop Mate';
        }
        
        // Lolli's Mate: Pawn advances from g6/g3 to h7/h2
        if (piece === 'p' && (fromSquare === 'g6' || fromSquare === 'g3') && (toSquare === 'h7' || toSquare === 'h2')) {
            return 'Lolli\'s Mate';
        }
        
        // Hook Mate: Rook mate with own piece blocking escape
        if (piece === 'r' && isEdge && blockingPieces >= 1) {
            return 'Hook Mate';
        }
        
        // Pawn delivers mate (always notable)
        if (piece === 'p') {
            return 'Pawn Mate';
        }
        
        // ========== PIECE COORDINATION MATES ==========
        const attackerMoves = verboseMoves.filter(m => m.color !== turn);
        const piecesUsed = new Set(attackerMoves.map(m => m.piece));
        
        const rookCount = verboseMoves.filter(m => m.piece === 'r' && m.color !== turn).length;
        if (piece === 'r' && rookCount >= 2) return 'Double Rook Mate';
        if (piece === 'q' && piecesUsed.has('r')) return 'Queen & Rook Battery';
        if (piece === 'q' && piecesUsed.has('b')) return 'Queen & Bishop Battery';
        if (piece === 'q' && piecesUsed.has('n')) return 'Queen & Knight Mate';
        if (piece === 'r' && piecesUsed.has('b')) return 'Rook & Bishop Mate';
        if (piece === 'n' && piecesUsed.has('b')) return 'Knight & Bishop Mate';
        
        const queenCount = verboseMoves.filter(m => m.piece === 'q' && m.color !== turn).length;
        if (queenCount >= 2 && piece === 'q') return 'Double Queen Mate';
        
        if (piecesUsed.size <= 2 && piece !== 'q' && piece !== 'r') return 'King & Minor Piece Mate';
        if (piecesUsed.size >= 2) return 'Piece Coordination Mate';
        
        return 'Checkmate';
    }

    async updateWinProbability() {
        // Completely hide eval bar for online games (real opponents)
        if (this.isOnlineGame) {
            const container = document.getElementById('evalBarContainer');
            if (container) container.classList.remove('visible');
            return;
        }
        // Skip during council deliberation — avoids engine contention with council queries
        if (this.councilMode) return;
        // Eval bar is pointless once the game is decided
        if (this.gameOver) return;
        // Serialize: never run two win-prob searches at once, and never fight
        // full game analysis for the same engine
        if (this._winProbBusy || this._analyzing) return;

        // Use the dedicated ANALYSIS engine — never the bot engine — so this search
        // cannot collide with the bot's own 'go' command on the same UCI stream
        if (!this.analysisEngine) {
            if (!this._analysisEngineInit) {
                this._analysisEngineInit = this.initAnalysisEngine();
            }
            try {
                this.analysisEngine = await this._analysisEngineInit;
            } catch (e) {
                this._analysisEngineInit = null; // allow retry on the next move
                return;
            }
            if (!this.analysisEngine) return;
        }

        const engine = this.analysisEngine;
        const fen = this.chess.fen();
        let evalScore = 0;
        this._winProbBusy = true;
        let finished = false;

        const finish = (withResult) => {
            if (finished) return;
            finished = true;
            this._winProbBusy = false;
            engine.removeEventListener('message', listener);
            if (!withResult) return;

            // Update win probability
            this.winProbability = this.calculateWinProbability(evalScore);

            // Bot games: show only eval value text (not the bar fill)
            this.updateEvalBar(evalScore);
        };

        const listener = (event) => {
            const message = event.data;
            const match = message.match(/score cp (-?\d+)/);
            const mateMatch = message.match(/score mate (-?\d+)/);

            if (mateMatch) {
                const mateIn = parseInt(mateMatch[1]);
                evalScore = mateIn > 0 ? 10000 : -10000;
                this._lastMateIn = Math.abs(mateIn);
            } else if (match) {
                evalScore = parseInt(match[1]);
                this._lastMateIn = null;
            }

            if (message.startsWith('bestmove')) {
                finish(true);
            }
        };

        engine.addEventListener('message', listener);
        engine.postMessage(`position fen ${fen}`);
        engine.postMessage('go movetime 1200');

        // Safety net: if bestmove never arrives (engine reset mid-search), release the lock
        setTimeout(() => finish(false), 6000);
    }

    updateEvalBar(evalScore) {
        const container = document.getElementById('evalBarContainer');
        const fill = document.getElementById('evalBarFill');
        const value = document.getElementById('evalBarValue');
        if (!container || !fill || !value) return;
        
        // Show container but hide the bar fill (keep only value text for bot games)
        container.classList.add('visible');
        fill.style.display = 'none';
        
        // Format the value text (always light text — the eval track is dark)
        if (Math.abs(evalScore) >= 10000) {
            // Mate score — use the real mate distance captured during the search
            const mateIn = this._lastMateIn != null ? this._lastMateIn : '';
            value.textContent = evalScore > 0 ? `M${mateIn}` : `-M${mateIn}`;
            value.style.color = '#f0f0f0';
        } else {
            const absCP = Math.abs(evalScore / 100);
            const sign = evalScore >= 0 ? '+' : '-';
            value.textContent = evalScore === 0 ? '0.0' : `${sign}${absCP.toFixed(1)}`;
            value.style.color = '#f0f0f0';
        }
    }

    /** Wait for a specific UCI message from an engine (e.g. 'uciok', 'readyok') */
    _waitForUciMessage(engine, predicate, timeoutMs = 10000) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                engine.removeEventListener('message', listener);
                reject(new Error(`Timeout waiting for UCI response (${timeoutMs}ms)`));
            }, timeoutMs);
            const listener = (event) => {
                const msg = event.data;
                if (predicate(msg)) {
                    clearTimeout(timer);
                    engine.removeEventListener('message', listener);
                    resolve(msg);
                }
            };
            engine.addEventListener('message', listener);
        });
    }

    async initStockfish() {
        const numThreads = Math.max(2, navigator.hardwareConcurrency || 4);
        const hashMB = 512;

        // Try NNUE engine first (requires SharedArrayBuffer support)
        if (window.NNUE_SUPPORTED && typeof window.Stockfish === 'function') {
            let rawEngine;
            try {
                rawEngine = await window.Stockfish();
                const engine = new NNUEWorkerAdapter(rawEngine);

                // First load compiles a 12.8 MB WASM module over the network;
                // 8 s was too tight on cold cache and caused a needless fallback.
                engine.postMessage('uci');
                await this._waitForUciMessage(engine, msg => msg === 'uciok', 20000);

                // Max-strength configuration for NNUE Stockfish
                engine.postMessage(`setoption name Threads value ${numThreads}`);
                engine.postMessage(`setoption name Hash value ${hashMB}`);
                engine.postMessage('setoption name Move Overhead value 10');
                engine.postMessage(`setoption name Contempt value ${this.contemptValue}`);
                engine.postMessage('isready');
                await this._waitForUciMessage(engine, msg => msg === 'readyok', 20000);

                console.log(`✅ NNUE Stockfish initialized (Threads=${numThreads}, Hash=${hashMB}MB, Overhead=10ms, Contempt=${this.contemptValue})`);
                return engine;
            } catch (error) {
                console.warn('⚠️ NNUE init failed, falling back to classic Worker:', error);
                // Clean up failed NNUE engine to prevent interference
                try { rawEngine && rawEngine.terminate && rawEngine.terminate(); } catch (e) {}
            }
        }
        // Fallback: classic Worker-based Stockfish (single-threaded, no Contempt support)
        try {
            const stockfish = new Worker('stockfish.js');
            stockfish.postMessage('uci');
            await this._waitForUciMessage(stockfish, msg => msg === 'uciok', 15000);
            stockfish.postMessage(`setoption name Hash value ${hashMB}`);
            stockfish.postMessage('isready');
            await this._waitForUciMessage(stockfish, msg => msg === 'readyok', 15000);
            console.log(`✅ Classic Stockfish initialized (Hash=${hashMB}MB)`);
            return stockfish;
        } catch (error) {
            console.error('❌ Failed to initialize Stockfish:', error);
            return null;
        }
    }

    /** Initialize LCZero — MCTS + neural network engine (architecturally diverse from Stockfish) */
    async initLCZero() {
        // LCZero needs: lc0/lc0.js (WASM engine), lc0/lc0_loader.js, tensorflow.js
        if (typeof window.CreateLC0Worker !== 'function') {
            console.warn('⚠️ LCZero loader not available (lc0_loader.js missing)');
            return null;
        }

        try {
            const worker = await window.CreateLC0Worker();

            // Wrap with Worker-compatible adapter (same pattern as NNUEWorkerAdapter)
            const adapter = {
                _worker: worker,
                _listeners: new Map(),
                postMessage(msg) { this._worker.postMessage(msg); },
                addEventListener(type, handler) {
                    if (type === 'message') {
                        const wrapped = (e) => handler({ data: e.data });
                        this._listeners.set(handler, wrapped);
                        this._worker.onmessage = (e) => {
                            for (const h of this._listeners.values()) h(e);
                        };
                    }
                },
                removeEventListener(type, handler) {
                    if (type === 'message') this._listeners.delete(handler);
                },
                terminate() {
                    this._listeners.clear();
                    if (this._worker.terminate) this._worker.terminate();
                }
            };

            // Determine which weights file to use
            // Priority: LC0_WEIGHTS_URL env, then strongest available local file
            const weightsUrl = window.LC0_WEIGHTS_URL || 'lc0/weights_320b_32195.dat.gz';

            // LCZero uses 'load <url>' to load neural network weights BEFORE uci
            adapter.postMessage('load ' + weightsUrl);

            // Wait for network load confirmation (LCZero sends 'loadok' when done)
            await this._waitForUciMessage(adapter, msg => msg === 'loadok', 30000);
            console.log('🧠 LCZero network weights loaded');

            // Standard UCI handshake
            adapter.postMessage('uci');
            await this._waitForUciMessage(adapter, msg => msg === 'uciok', 10000);

            // Configure LCZero for maximum strength
            adapter.postMessage('setoption name WeightsFile value ' + weightsUrl);
            adapter.postMessage('setoption name MinibatchSize value 256');
            adapter.postMessage('setoption name MaxPrefetch value 32');
            adapter.postMessage('setoption name CPuct value 3.5');  // High exploration = creative play
            adapter.postMessage('isready');
            await this._waitForUciMessage(adapter, msg => msg === 'readyok', 15000);

            console.log('✅ LCZero engine initialized (MCTS + neural network)');
            return adapter;
        } catch (error) {
            console.warn('⚠️ LCZero init failed (engine or weights unavailable):', error.message);
            return null;
        }
    }

    _initEngineAsync() {
        // Single-flight: concurrent callers share one init; a failed init may retry.
        if (this._engineInitPromise) return this._engineInitPromise;
        this._engineInitPromise = this._doInitEngines().finally(() => {
            if (!this.stockfish) this._engineInitPromise = null;
        });
        return this._engineInitPromise;
    }

    async _doInitEngines() {
        // Stockfish first — the bot cannot move without it. The ws:// bridges only
        // exist when start-engines.sh is running locally; in the browser they
        // refuse immediately.
        try {
            const reckless = new RecklessClient();
            await reckless.connect('ws://localhost:9001');
            reckless.postMessage('uci');
            await this._waitForUciMessage(reckless, msg => msg === 'uciok', 8000);
            const numThreads = Math.max(2, navigator.hardwareConcurrency || 4);
            reckless.postMessage(`setoption name Threads value ${numThreads}`);
            reckless.postMessage('setoption name Hash value 4096');
            reckless.postMessage('setoption name Move Overhead value 10');
            reckless.postMessage('isready');
            await this._waitForUciMessage(reckless, msg => msg === 'readyok', 8000);
            this.recklessEngine = reckless;
            console.log(`✅ Server Stockfish 18 initialized (native, Threads=${numThreads}, Hash=4096MB)`);
        } catch (e) {
            this.recklessEngine = null;
        }

        let recklessBridge = null;
        try {
            const recklessClient = new RecklessClient();
            await recklessClient.connect('ws://localhost:9002');
            recklessClient.postMessage('uci');
            await this._waitForUciMessage(recklessClient, msg => msg === 'uciok', 8000);
            const numThreads = Math.max(2, navigator.hardwareConcurrency || 4);
            recklessClient.postMessage(`setoption name Threads value ${numThreads}`);
            recklessClient.postMessage('setoption name Hash value 4096');
            recklessClient.postMessage('setoption name MoveOverhead value 10');
            recklessClient.postMessage('isready');
            await this._waitForUciMessage(recklessClient, msg => msg === 'readyok', 8000);
            recklessBridge = recklessClient;
            console.log('✅ Reckless v0.9.0 initialized (native bridge)');
        } catch (e) {
            recklessBridge = null;
        }

        this.stockfish = recklessBridge || await this.initStockfish();
        this.stockfishReady = !!this.stockfish;
        if (!this.stockfish) {
            console.error('❌ All Stockfish variants failed to initialize');
        }

        // LCZero (neural, Council/analysis) loads in the background so its slow
        // weight load can never delay the bot's first move.
        this._initLc0Async();
    }

    _initLc0Async() {
        if (this._lc0InitPromise) return this._lc0InitPromise;
        this._lc0InitPromise = (async () => {
            try {
                const lc0 = new RecklessClient();
                await lc0.connect('ws://localhost:9003');
                lc0.postMessage('uci');
                await this._waitForUciMessage(lc0, msg => msg === 'uciok', 10000);
                lc0.postMessage('isready');
                await this._waitForUciMessage(lc0, msg => msg === 'readyok', 15000);
                this.lczero = lc0;
                this.lczeroReady = true;
                console.log('✅ Server-side LCZero initialized (native)');
            } catch (e) {
                const wasm = await this.initLCZero();
                this.lczero = wasm;
                this.lczeroReady = !!wasm;
            }
        })().catch(e => {
            console.warn('⚠️ LCZero unavailable:', e.message);
            this.lczero = null;
            this.lczeroReady = false;
        });
        return this._lc0InitPromise;
    }

    /** Apply Contempt value to all engines that support it (NNUE Stockfish + bridge engine) */
    _setContempt(value) {
        this.contemptValue = value;
        const cmd = `setoption name Contempt value ${value}`;
        // NNUE Stockfish (WASM build) supports Contempt
        if (this.stockfish && this.stockfish.postMessage) {
            try { this.stockfish.postMessage(cmd); } catch (e) {}
        }
        // Server Stockfish 18 ignores Contempt (no such option), but sending is harmless
        if (this.recklessEngine && typeof this.recklessEngine.postMessage === 'function') {
            try { this.recklessEngine.postMessage(cmd); } catch (e) {}
        }
        console.log(`⚡ Contempt set to ${value} (applied to engines that support it)`);
    }

    _getBotEngine() {
        // All three engines have equal say (weights 2-2-2) in Grandmaster Council mode.
        // For direct play: Server SF 18 when bot is winning (deepest, fastest),
        // otherwise Reckless v0.9.0 or WASM Stockfish (more balanced).
        // winProbability.loss = bot's win prob (from player's perspective).
        const botWinProb = this.winProbability ? this.winProbability.loss : 0;
        if (botWinProb > 50 && this.recklessEngine) {
            return this.recklessEngine;
        }
        return this.stockfish;
    }

    /** Quick blunder check: verify a proposed move isn't tactically unsound */
    async _quickVerifyMove(currentFen, proposedMove, knownScore = 0) {
        // Clone position and make the proposed move
        const board = new Chess(currentFen);
        try {
            board.move({
                from: proposedMove.substring(0, 2),
                to: proposedMove.substring(2, 4),
                promotion: proposedMove.length > 4 ? proposedMove[4] : 'q'
            });
        } catch (e) {
            console.warn(`⚠️ Tactical Alarm: illegal move ${proposedMove} — ${e.message}`);
            return { safe: false, reason: 'Illegal move', details: e.message };
        }

        // Static checks (instant, no engine needed)
        // NOTE: chess.js 0.10.3 API is snake_case (in_checkmate, in_draw, ...)
        if (board.in_checkmate()) {
            return { safe: true, reason: 'Checkmate!' };
        }
        if (board.in_draw() || board.in_stalemate() || board.in_threefold_repetition()) {
            // Only flag a draw as unsafe when the mover was clearly winning —
            // salvaging a draw from a lost position is GOOD chess, not a blunder
            if (knownScore > 150) {
                console.warn(`⚠️ Tactical Alarm: ${proposedMove} throws away a winning position (draw)`);
                return { safe: false, reason: 'Winning position thrown away (draw)', details: 'Position is drawn after this move' };
            }
            return { safe: true, reason: 'Draw salvaged' };
        }

        // Use native Server Stockfish 18 for tactical alarm (native speed, depth 30+ in 1s)
        if (this.recklessEngine) {
            console.log(`🔍 Tactical Alarm verifying ${proposedMove}...`);
            const oppResult = await this._queryEngine(this.recklessEngine, board.fen(), 'Tactical Alarm', 1000);
            if (oppResult.score < -300) {
                const details = `Position drops from current eval to ${oppResult.scoreDisplay} (opponent winning)`;
                console.warn(`⚠️ Tactical Alarm: ${proposedMove} FLAGGED — ${details}`);
                return { safe: false, reason: 'Opponent gets winning advantage', details };
            }
            if (oppResult.score < -100) {
                const details = `Position worsens to ${oppResult.scoreDisplay}`;
                console.warn(`⚠️ Tactical Alarm: ${proposedMove} slightly suspect — ${details}`);
            }
            console.log(`✅ Tactical Alarm: ${proposedMove} verified safe`);
        }

        return { safe: true };
    }

    /** Start Stockfish-style PV pondering — extract the principal variation from a single deep search.
     *  Instead of querying the engine 8 times (4 levels × 2 queries), we query ONCE with go movetime
     *  and extract the PV line from Stockfish's info output. This gives us 6-15 moves of predicted play,
     *  exactly what Stockfish's search tree produces internally. */
    _startPonder() {
        if (!this.recklessEngine || this.gameOver || this.isOnlineGame) return;
        this._ponderChain = [];
        this._ponderStartFen = this.chess.fen();
        this._ponderActive = true;
        this._ponderPv = [];
        this._ponderBestLine = [];
        console.log('🧠 ════════════════════════════════════════════════');
        console.log('🧠  PV PONDERING — extracting Stockfish search tree');
        console.log('🧠 ════════════════════════════════════════════════');

        // Run PV extraction in background (non-blocking, returns immediately)
        this._extractPV().catch(e => {
            if (!this._ponderActive) return;
            console.warn('🧠 PV pondering interrupted:', e.message.slice(0, 60));
        });
    }

    /** Extract the PV (principal variation) from Stockfish's search — this is the predicted best line
     *  for BOTH sides, exactly what Stockfish's alpha-beta search tree produces. */
    async _extractPV() {
        const fen = this._ponderStartFen;
        if (!this._ponderActive) return;

        // Query the analysis engine once with 6 seconds — Stockfish will output info lines
        // containing "pv e2e4 e7e5 g1f3 b8c6 ..." which is the predicted best play
        const result = await this._queryEngineWithPV(this.recklessEngine, fen, 'PV Ponder', 6000);
        if (!this._ponderActive || !result.pv || result.pv.length < 2) return;

        this._ponderPv = result.pv;
        const pv = result.pv;

        // Parse the PV into alternating opponent/bot moves
        // PV[0] = bot's best move (Stockfish's response to the current position)
        // PV[1] = predicted opponent response
        // PV[2] = bot's follow-up
        // etc.
        const chain = [];
        let currentFen = fen;
        let isBotTurn = true; // It's the bot's turn to move (we're pondering after bot moved)

        for (let i = 0; i < pv.length; i++) {
            const move = pv[i];
            if (!this._ponderActive) return;

            const board = new Chess(currentFen);
            try {
                board.move({ from: move.substring(0, 2), to: move.substring(2, 4), promotion: move.length > 4 ? move[4] : 'q' });
            } catch (e) { break; }

            const type = isBotTurn ? 'bot' : 'opponent';
            const score = isBotTurn ? result.score : 0;
            const scoreDisplay = isBotTurn ? result.scoreDisplay : '—';
            chain.push({ level: Math.floor(i / 2), type, fen: currentFen, move, score, scoreDisplay });
            this._ponderChain = chain;

            currentFen = board.fen();
            isBotTurn = !isBotTurn;
        }

        // Store the full predicted line for fast lookup when player moves
        this._ponderBestLine = chain;
        console.log(`🧠 ════════════════════════════════════════════════`);
        console.log(`🧠  PV PONDERED: ${pv.length} moves deep (${pv.join(' → ')})`);
        console.log(`🧠 ════════════════════════════════════════════════`);
    }

    /** Stop pondering immediately — kills the background search so the engine is free for council.
     *  Returns the PV tree for the player's actual move if it was predicted. */
    _stopPonder(playerMoveUCI) {
        this._ponderActive = false;
        // Stop the engine's search immediately so it's free for council queries
        try { this.recklessEngine.postMessage('stop'); } catch (e) {}
        const chain = this._ponderChain || [];
        const pv = this._ponderPv || [];
        this._ponderChain = null;
        this._ponderPv = null;
        this._ponderStartFen = null;
        this._ponderBestLine = null;

        if (chain.length === 0) {
            console.log('🧠 No pondering chain available');
            return null;
        }

        // Find the player's move in the PV tree — if it matches a predicted opponent move,
        // the bot's response is already computed at the next index
        let matchedIndex = -1;
        if (playerMoveUCI && pv.length > 0) {
            // The PV alternates: bot, opponent, bot, opponent, ...
            // Player's move should match an opponent move (even indices in the PV from bot's perspective)
            // In the PV: pv[0]=bot, pv[1]=opponent, pv[2]=bot, pv[3]=opponent, ...
            // Player's move should match pv[1], pv[3], pv[5], etc.
            for (let i = 1; i < pv.length; i += 2) {
                if (pv[i] === playerMoveUCI) {
                    matchedIndex = i;
                    break;
                }
            }
        }

        if (matchedIndex >= 0 && matchedIndex + 1 < pv.length) {
            // Player's move matched the PV! We have the bot's response pre-computed
            const botResponse = pv[matchedIndex + 1];
            const botIndex = chain.findIndex(c => c.type === 'bot' && c.move === botResponse);
            const botScore = botIndex >= 0 ? chain[botIndex].score : 0;
            const botScoreDisplay = botIndex >= 0 ? chain[botIndex].scoreDisplay : '0.0';
            console.log(`🧠 🎯 PV MATCH! Player played ${playerMoveUCI} → predicted bot response: ${botResponse} (${botScoreDisplay})`);
            console.log(`🧠    Remaining PV: ${pv.slice(matchedIndex + 1).join(' → ')}`);
            return { matched: true, botResponse, botScore, botScoreDisplay, pvRemaining: pv.slice(matchedIndex + 1) };
        }

        if (playerMoveUCI) {
            console.log(`🧠 Player played ${playerMoveUCI} — not in PV tree (expected ${pv[1] || '?'})`);
        }

        return { matched: false, pv };
    }

    /** Detect closed/blockaded positions — pawn walls, locked chains, fortress patterns.
     *  These are exactly where Stockfish's NNUE tends to be overconfident about its eval,
     *  because long-term plans matter more than immediate tactics. */
    _isClosedPosition(fen) {
        const board = new Chess(fen);
        const moves = board.moves();
        const moveCount = moves.length;
        const captureMoves = moves.filter(m => m.includes('x')).length;
        const pawns = (fen.split(' ')[0].match(/[pP]/g) || []).length;
        if (pawns < 8) return false; // open endgame — alpha-beta engines are reliable

        // Few captures + low mobility = closed position
        if (captureMoves <= 2 && moveCount < 28) return true;

        // Count pawns blocked directly by enemy pawns (locked chains)
        let blockedPawns = 0;
        const grid = board.board();
        for (let r = 0; r < 8; r++) {
            for (let c = 0; c < 8; c++) {
                const p = grid[r][c];
                if (p && p.type === 'p') {
                    const dir = p.color === 'w' ? -1 : 1;
                    const frontRow = grid[r + dir];
                    if (frontRow) {
                        const front = frontRow[c];
                        if (front && front.color !== p.color) blockedPawns++;
                    }
                }
            }
        }
        if (blockedPawns >= 4) return true;

        // No captures at all + pawns still mostly on original files = locked structure
        if (captureMoves === 0 && moveCount <= 32) return true;

        return false;
    }

    /** Assess position complexity to determine how much time the council needs */
    _assessComplexity(fen) {
        const board = new Chess(fen);
        const moves = board.moves();
        const moveCount = moves.length;
        const inCheck = board.in_check();
        const captures = moves.filter(m => m.includes('x')).length;
        const checks = moves.filter(m => m.includes('+')).length;
        const pieceCount = (fen.split(' ')[0].match(/[pnbrqk]/gi) || []).length;
        const gameMoves = this.chess ? this.chess.history().length : 0;

        let complexity = 0;
        if (moveCount > 40) complexity += 3;
        else if (moveCount > 25) complexity += 1;
        else if (moveCount < 10) complexity -= 1;
        if (inCheck) complexity += 3;
        if (captures > 4) complexity += 2;
        if (checks > 2) complexity += 2;
        if (pieceCount <= 10) complexity += 2;
        if (pieceCount <= 6) complexity += 3;

        let baseMs;
        if (complexity >= 5)      baseMs = 12000;
        else if (complexity >= 3) baseMs = 8000;
        else if (complexity <= 0) baseMs = 3000;
        else                      baseMs = 5000;

        if (gameMoves < 12) baseMs = Math.max(3000, Math.round(baseMs * 0.5));

        return { complexity, baseMs, moveCount, inCheck, pieceCount };
    }

    /** Describe an engine's move in human terms for console logging */
    _describeEngineThought(fen, move, score, scoreDisplay) {
        if (!move) return '';
        const board = new Chess(fen);
        const from = move.substring(0, 2);
        const to = move.substring(2, 4);
        const piece = board.get(from);
        if (!piece) return `"I'm analyzing ${move}..."`;

        const captured = board.get(to);
        const color = piece.color === 'w' ? 'White' : 'Black';
        const pType = piece.type;
        const pNames = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
        let description = '';

        try {
            const prom = move.length > 4 ? move[4] : 'q';
            board.move({ from, to, promotion: prom });
        } catch (e) {
            return `"I'm considering ${move}"`;
        }

        // === Tactical outcomes (highest priority) ===
        // NOTE: chess.js 0.10.3 API is snake_case (in_checkmate, in_check, ...)
        if (board.in_checkmate()) {
            description = `Checkmate! ${move} ends the game — the king has nowhere to run`;
        } else if (board.in_stalemate()) {
            description = `${move} would draw by stalemate — opponent has no legal moves`;
        } else if (board.in_check()) {
            if (captured) {
                description = `${move} is a discovered check — capturing ${pNames[captured.type]} while delivering check`;
            } else {
                description = `${pNames[pType]} gives check with ${move} — forcing a response`;
            }
        }
        // === Captures ===
        else if (captured) {
            const capName = pNames[captured.type] || 'piece';
            const pieceVals = { p: 1, n: 3, b: 3, r: 5, q: 9 };
            const myVal = pieceVals[pType] || 1;
            const capVal = pieceVals[captured.type] || 1;
            const netGain = capVal - myVal;
            if (netGain > 0 && captured.type !== 'k') {
                description = `${move} wins material — ${pNames[pType]} captures ${capName} (+${netGain} net gain)`;
            } else if (netGain < 0) {
                description = `${move} sacrifices ${pNames[pType]} for ${capName} (${netGain} net) — likely positional compensation`;
            } else {
                description = `${move} trades ${pNames[pType]} for ${capName} — equal material exchange`;
            }
        }
        // === Castling ===
        else if (pType === 'k' && Math.abs(to.charCodeAt(0) - from.charCodeAt(0)) === 2) {
            const side = (to === 'g1' || to === 'g8') ? 'kingside' : 'queenside';
            description = `${move} castles ${side} — king finds shelter behind a pawn wall, rook enters the game`;
        }
        // === Pawn moves ===
        else if (pType === 'p') {
            const fileIdx = to.charCodeAt(0) - 96; // a=1, b=2, ...
            if (to[1] === '1' || to[1] === '8') {
                const promPiece = move.length > 4 ? move[4] : 'q';
                description = `${move} pawn promotes to ${promPiece === 'q' ? 'queen' : promPiece} — a new powerhouse arrives`;
            } else if (fileIdx >= 3 && fileIdx <= 6) {
                description = `${move} central pawn advance — fighting for control of squares d4/d5/e4/e5`;
            } else if (fileIdx <= 2) {
                description = `${move} queenside pawn push — gaining space on the left flank`;
            } else {
                description = `${move} kingside pawn advance — creating attacking angles`;
            }
        }
        // === Knight moves ===
        else if (pType === 'n') {
            const fileIdx = to.charCodeAt(0) - 96;
            if (fileIdx >= 3 && fileIdx <= 6 && (to[1] === '5' || to[1] === '4' || to[1] === '6')) {
                description = `${move} centralizes the knight to ${to} — an outpost dominating key squares`;
            } else if (fileIdx <= 2 || fileIdx >= 7) {
                description = `${move} repositions knight to the rim — a tactical maneuver`;
            } else {
                description = `${move} improves knight position — preparing to jump into the action`;
            }
        }
        // === Bishop moves ===
        else if (pType === 'b') {
            const bFileIdx = to.charCodeAt(0) - 96;
            if ((to === 'g2' || to === 'b2' || to === 'g7' || to === 'b7') &&
                (from === 'f1' || from === 'c1' || from === 'f8' || from === 'c8')) {
                description = `${move} fianchettos the bishop — a long-range threat down the diagonal`;
            } else if (bFileIdx >= 3 && bFileIdx <= 6 && (to[1] === '5' || to[1] === '4' || to[1] === '6')) {
                description = `${move} activates bishop to ${to} — controlling both the center and flanks`;
            } else {
                description = `${move} develops the ${color.toLowerCase()} bishop — opening lines for pressure`;
            }
        }
        // === Rook moves ===
        else if (pType === 'r') {
            const fileIdx = to.charCodeAt(0) - 96;
            if (fileIdx === 4 || fileIdx === 5) {
                description = `${move} centralizes rook to ${to} — dominating the open file`;
            } else {
                description = `${move} activates the rook — bringing the heavy artillery into play`;
            }
        }
        // === Queen moves ===
        else if (pType === 'q') {
            if (score > 200) {
                description = `${move} launches the queen into the attack — maximum pressure`;
            } else if (score < -200) {
                description = `${move} rallies the queen to defend — trying to hold a difficult position together`;
            } else {
                description = `${move} posts the queen on ${to} — centralization with maximum flexibility`;
            }
        }
        // === King moves ===
        else if (pType === 'k') {
            const fileIdx = to.charCodeAt(0) - 96;
            if (fileIdx <= 2 || fileIdx >= 7) {
                description = `${move} walks the king to the wing — preparing for endgame activity`;
            } else {
                description = `${move} centralizes the king — a classic endgame principle`;
            }
        }

        // === Evaluation context with actual score ===
        let evalComment = '';
        const absScore = Math.abs(score);
        if (Math.abs(score) >= 10000) {
            evalComment = score > 0 ? '! Forcing checkmate' : '! Running from checkmate';
        } else if (absScore <= 30) {
            evalComment = `= Position dead equal (${scoreDisplay})`;
        } else if (score > 500) {
            evalComment = `+- Decisive winning advantage (+${scoreDisplay})`;
        } else if (score > 200) {
            evalComment = `± Clear advantage (+${scoreDisplay})`;
        } else if (score > 50) {
            evalComment = `+= Slight edge (+${scoreDisplay})`;
        } else if (score < -500) {
            evalComment = `-+ Position is critical (${scoreDisplay})`;
        } else if (score < -200) {
            evalComment = `∓ Clear disadvantage (${scoreDisplay})`;
        } else if (score < -50) {
            evalComment = `=+ Slightly worse (${scoreDisplay})`;
        }

        return `"${description}. ${evalComment}"`;
    }

    /** Query Lichess Syzygy tablebase for perfect endgame moves (up to 7 pieces, free API) */
    async _queryTablebase(fen) {
        // Count pieces on the board — tablebase only works for <= 7 pieces
        const pieceCount = (fen.split(' ')[0].match(/[pnbrqk]/gi) || []).length;
        if (pieceCount > 7) return null;

        console.log(`🏛️  Querying Lichess tablebase (${pieceCount} pieces)...`);
        try {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 5000);
            const response = await fetch(
                `https://tablebase.lichess.ovh/standard?fen=${encodeURIComponent(fen)}`,
                { signal: controller.signal }
            );
            clearTimeout(timeout);
            if (!response.ok) return null;
            const data = await response.json();
            if (!data.moves || data.moves.length === 0) return null;

            // Pick the best move: prefer winning moves, then drawing, then losing
            const categoryRank = { win: 3, draw: 2, loss: 1 };
            let bestMove = null, bestRank = 0;
            for (const m of data.moves) {
                const rank = categoryRank[m.category] || 0;
                if (rank > bestRank) {
                    bestRank = rank;
                    bestMove = m;
                }
            }

            if (bestMove) {
                const outcome = data.category === 'win' ? 'winning' :
                                data.category === 'loss' ? 'losing' : 'drawn';
                console.log(`✅ Tablebase: ${bestMove.uci} (${outcome}, ${bestMove.category})`);
                return {
                    move: bestMove.uci,
                    outcome: data.category,
                    san: bestMove.san,
                    from: bestMove.uci.substring(0, 2),
                    to: bestMove.uci.substring(2, 4)
                };
            }
            return null;
        } catch (e) {
            console.warn('⚠️ Tablebase query failed:', e.message);
            return null;
        }
    }

    /** Grandmaster Council: query all engines and vote on the best move (enhanced) */
    async consultationBestMove(fen, callback) {
        console.log('');
        console.log('🏛️ ════════════════════════════════════════');
        console.log('🏛️  GRANDMASTER COUNCIL CONVENED');
        console.log('🏛️ ════════════════════════════════════════');
        console.log(`📌 Position: ${fen}`);

        // Weights follow measured strength on this machine: Stockfish 18 and Reckless
        // both search 700k-900k nodes/s, LCZero runs the 320b net on CPU at ~13 nodes/s.
        // LCZero must never be able to decide a split between the two alpha-beta engines.
        const engines = [
            { engine: this.recklessEngine,  name: 'Server Stockfish 18', weight: 3, icon: '🖥️', searchMs: 0, family: 'alpha-beta', senior: true },
            { engine: this.stockfish,       name: 'Reckless v0.9.0',     weight: 3, icon: '⚡',  searchMs: 0, family: 'alpha-beta' },
            { engine: this.lczero,          name: 'LCZero',              weight: 1, icon: '🌐',  searchMs: 0, family: 'neural' }
        ];
        // An engine that searched fewer than this many nodes abstains instead of voting.
        const MIN_VOTE_NODES = 200;

        // Adaptive time: assess complexity and scale search time accordingly
        const posInfo = this._assessComplexity(fen);
        const baseMs = posInfo.baseMs;
        // LCZero's BLAS backend saturates every core while returning ~13 nodes/s, so a
        // full budget both adds noise and starves the two engines that can calculate.
        // Give it a short look — long enough to produce a move for the panel — and let
        // the alpha-beta pair keep the machine for the rest of the window.
        for (const e of engines) {
            e.searchMs = e.family === 'neural'
                ? Math.min(2500, Math.max(1500, Math.round(baseMs * 0.25)))
                : baseMs;
        }
        console.log(`⏱️  Adaptive time: ${baseMs}ms/move (complexity=${posInfo.complexity}, pieces=${posInfo.pieceCount}, inCheck=${posInfo.inCheck})`);

        // Filter out unavailable engines
        const available = engines.filter(e => e.engine);
        if (available.length === 0) {
            console.warn('🏛️  No engines available!');
            callback(null);
            return;
        }

        console.log(`🏛️  Engines: ${available.map(e => `${e.icon}${e.name}(×${e.weight})`).join(', ')}`);

        // Check tablebase first — if position has <= 7 pieces, we get a perfect answer instantly
        const tbResult = await this._queryTablebase(fen);
        if (tbResult) {
            console.log(`🏛️  Tablebase override: ${tbResult.move} (perfect play)`);
            this._councilResults = [];
            this._councilMove = tbResult.move;
            callback({
                from: tbResult.from,
                to: tbResult.to,
                promotion: 'q'
            });
            return;
        }

        // Send FEN to all engines in parallel for the same adaptive budget.
        // No early-stop: with three unequal engines, "consensus" lets the weakest
        // member stop the strongest one mid-search.
        const results = await Promise.all(available.map(e =>
            this._queryEngine(e.engine, fen, e.name, e.searchMs)
        ));

        // Build council results
        this._councilFen = fen;
        this._councilResults = available.map((e, i) => {
            const r = results[i] || {};
            return {
                name: e.name,
                icon: e.icon,
                move: r.move || null,
                score: r.score || 0,
                scoreDisplay: r.scoreDisplay || '—',
                nodes: r.nodes || 0,
                weight: e.weight,
                family: e.family,
                senior: !!e.senior,
                abstained: !r.move || (r.nodes || 0) < MIN_VOTE_NODES
            };
        });

        // Log all votes before tallying with engine thoughts
        console.log(`🏛️ ──────── Council Votes ────────`);
        for (const r of this._councilResults) {
            const thought = r.move ? this._describeEngineThought(fen, r.move, r.score, r.scoreDisplay) : '';
            const voteStr = r.move ? `${r.move} (${r.scoreDisplay}, weight ×${r.weight})` : 'ABSTAIN (no move)';
            console.log(`${r.icon} ${r.name}: ${voteStr} ${thought}`);
        }

        // The two alpha-beta engines are the real council. When they agree, that is the
        // answer. When they disagree, the neural engine's vote must not break the tie:
        // a CPU LCZero runs at ~13 nodes/s, so its opinion on that split is noise.
        const abResults = this._councilResults.filter(r => r.family === 'alpha-beta' && !r.abstained);
        const abSplit = new Set(abResults.map(r => r.move)).size > 1;

        // Weighted vote. Abstaining engines (too few nodes) do not count.
        const voteTally = {};
        for (const r of this._councilResults) {
            if (!r.move || r.abstained) continue;
            if (abSplit && r.family !== 'alpha-beta') continue;
            voteTally[r.move] = (voteTally[r.move] || 0) + r.weight;
        }

        // Winner: highest weight. A tie means the alpha-beta engines disagree, so the
        // tie is settled by re-evaluating both moves with the strongest engine — never
        // by comparing raw scores from different engines, whose scales are not the same.
        const ranked = Object.entries(voteTally).sort((a, b) => b[1] - a[1]);
        let topMove = null, topWeight = 0;

        if (ranked.length === 0) {
            const senior = this._councilResults.find(r => r.senior && r.move);
            topMove = senior ? senior.move : ((this._councilResults.find(r => r.move) || {}).move || null);
            console.warn(`🏛️  No valid votes — falling back to ${topMove}`);
        } else if (ranked.length > 1 && ranked[0][1] === ranked[1][1]) {
            const candidates = ranked.filter(([, w]) => w === ranked[0][1]).map(([m]) => m);
            console.log(`🏛️  Split vote (${candidates.join(' / ')}) — Stockfish 18 arbitrates`);
            topMove = await this._arbitrateMoves(fen, candidates, posInfo.baseMs);
            topWeight = ranked[0][1];
            if (!topMove) topMove = ranked[0][0];
        } else {
            topMove = ranked[0][0];
            topWeight = ranked[0][1];
        }

        console.log(`🏛️ ──────── Vote Tally ────────`);
        for (const r of this._councilResults) {
            const note = r.abstained ? ` abstained (${r.nodes} nodes)` : ` vote ${r.move} x${r.weight}`;
            console.log(`   ${r.name}:${note}`);
        }
        for (const [move, weight] of ranked) {
            const marker = (move === topMove) ? ' ← SELECTED' : '';
            console.log(`   ${move}: ${weight} points${marker}`);
        }

        // Verify the winning move isn't a blunder using tactical alarm
        if (this.recklessEngine && topMove && this._councilResults.some(r => r.move === topMove && r.score > -200)) {
            // Pass the engines' score for this move so draw-detection can tell
            // "threw away a win" apart from "salvaged a draw from a lost game"
            const topScore = Math.max(...this._councilResults.filter(r => r.move === topMove).map(r => r.score));
            const verification = await this._quickVerifyMove(fen, topMove, topScore);
            if (!verification.safe) {
                console.warn(`⚠️ ⚠️ ⚠️ TACTICAL ALARM: ${topMove} FLAGGED — ${verification.reason}`);
                console.warn(`⚠️  Falling back to second choice...`);

                // Find second best move
                let fallbackMove = null, fallbackWeight = 0, fallbackScore = -Infinity;
                for (const [move, weight] of Object.entries(voteTally)) {
                    if (move === topMove) continue;
                    const moveResults = this._councilResults.filter(r => r.move === move);
                    const bestScore = Math.max(...moveResults.map(r => r.score));
                    if (weight > fallbackWeight || (weight === fallbackWeight && bestScore > fallbackScore)) {
                        fallbackWeight = weight;
                        fallbackScore = bestScore;
                        fallbackMove = move;
                    }
                }

                if (fallbackMove) {
                    console.log(`🏛️  Fallback: ${fallbackMove} (${fallbackWeight} votes)`);
                    topMove = fallbackMove;
                } else {
                    console.warn('🏛️  No fallback available, using flagged move anyway');
                }
            }
        }

        // Mark the chosen move in results
        for (const r of this._councilResults) {
            r.chosen = (r.move === topMove);
        }

        this._councilMove = topMove;
        this.showCouncilPanel();

        console.log(`🏛️ ═══════ FINAL DECISION: ${topMove} ═══════`);
        console.log('');

        // Convert UCI to coordinate format
        const from = topMove.substring(0, 2);
        const to = topMove.substring(2, 4);
        const promotion = topMove.length > 4 ? topMove[4] : 'q';
        callback({ from, to, promotion });
    }

    /** Query a single engine for bestmove + score (used by Grandmaster Council) */
    _queryEngine(engine, fen, label, movetime) {
        if (movetime === undefined) movetime = 5000;
        console.log(`🔍 ${label} thinking... (movetime=${movetime}ms)`);
        return new Promise((resolve) => {
            let bestScore = 0, bestMove = null, scoreDisplay = '0.0', nodes = 0;
            const timeout = setTimeout(() => {
                engine.removeEventListener('message', listener);
                // Free the engine: an escaped search would eat the next move's time
                try { engine.postMessage('stop'); } catch (e) {}
                console.warn(`⏰ ${label}: no response within ${movetime + 1000}ms (last: ${bestMove || 'none'}, ${nodes} nodes) — abstaining`);
                resolve({ move: bestMove, score: bestScore, scoreDisplay, nodes });
            }, movetime + 1000);

            const listener = (event) => {
                const msg = event.data;
                // Node count tells us how much search actually happened — an engine
                // that returns a move after 50 nodes is guessing, not analysing.
                const nodesMatch = msg.match(/\bnodes (\d+)/);
                if (nodesMatch) nodes = parseInt(nodesMatch[1]);
                const cpMatch = msg.match(/score cp (-?\d+)/);
                const mateMatch = msg.match(/score mate (-?\d+)/);
                if (cpMatch) {
                    bestScore = parseInt(cpMatch[1]);
                    scoreDisplay = (bestScore / 100).toFixed(1);
                }
                if (mateMatch) {
                    const mateIn = parseInt(mateMatch[1]);
                    bestScore = mateIn > 0 ? 10000 : -10000;
                    scoreDisplay = 'M' + mateIn;
                }
                const bestMoveMatch = msg.match(/^bestmove\s+(\S+)/);
                if (bestMoveMatch && bestMoveMatch[1] !== '(none)') {
                    clearTimeout(timeout);
                    engine.removeEventListener('message', listener);
                    bestMove = bestMoveMatch[1];
                    // Thought-logging must never deadlock the search — resolve first
                    let thought = '';
                    try {
                        thought = (label !== 'Tactical Alarm') ? this._describeEngineThought(fen, bestMove, bestScore, scoreDisplay) : '';
                    } catch (e) {
                        console.warn('⚠️ Engine thought description failed:', e);
                    }
                    console.log(`✅ ${label} → ${bestMove} (${scoreDisplay}) [${nodes} nodes] ${thought}`);
                    resolve({ move: bestMove, score: bestScore, scoreDisplay, nodes });
                }
            };
            engine.addEventListener('message', listener);
            // No ucinewgame here: the transposition table is keyed by position, so keeping
            // it warm across moves only helps, and clearing a 4GB table costs real search time.
            engine.postMessage(`position fen ${fen}`);
            engine.postMessage(`go movetime ${movetime}`);
        });
    }

    /** Settle a split vote. The two alpha-beta engines disagree, so give the strongest
     *  one a fresh, longer search on the disputed position. Its transposition table is
     *  still warm from the first pass, so this searches deeper than a cold repeat would,
     *  and it can even surface a third move both engines overlooked. Never compare raw
     *  scores across different engines — their scales are not the same. */
    async _arbitrateMoves(fen, candidates, ms) {
        const judge = this.recklessEngine || this.stockfish;   // recklessEngine = Stockfish 18
        if (!judge) return candidates[0];
        if (!candidates || candidates.length < 2) return candidates ? candidates[0] : null;

        const budget = Math.max(2500, Math.round(ms || 3000));
        const res = await this._queryEngine(judge, fen, 'Arbiter', budget);
        if (!res.move) {
            console.warn('🏛️  Arbiter returned no move — keeping the senior vote');
            return candidates[0];
        }
        const why = candidates.includes(res.move) ? 'backs one of the split moves' : 'found a third move';
        console.log(`🏛️  Arbiter ${why}: ${res.move} (${res.scoreDisplay}, depth-first re-search)`);
        return res.move;
    }

    /** Query engine with PV extraction — returns best move, score, AND full principal variation line.
     *  The PV is Stockfish's own predicted sequence of moves (both sides), extracted from the info output.
     *  This is exactly what Stockfish's search tree produces internally — we just read it. */
    _queryEngineWithPV(engine, fen, label, movetime) {
        if (movetime === undefined) movetime = 5000;
        return new Promise((resolve) => {
            let bestScore = 0, bestMove = null, scoreDisplay = '0.0', pv = '';
            const timeout = setTimeout(() => {
                engine.removeEventListener('message', listener);
                // Keep the return shape identical to the success path: callers expect an array
                resolve({ move: bestMove, score: bestScore, scoreDisplay, pv: pv.split(/\s+/).filter(s => s.length >= 4) });
            }, movetime + 1000);

            const listener = (event) => {
                const msg = event.data;
                const cpMatch = msg.match(/score cp (-?\d+)/);
                const mateMatch = msg.match(/score mate (-?\d+)/);
                if (cpMatch) {
                    bestScore = parseInt(cpMatch[1]);
                    scoreDisplay = (bestScore / 100).toFixed(1);
                }
                if (mateMatch) {
                    const mateIn = parseInt(mateMatch[1]);
                    bestScore = mateIn > 0 ? 10000 : -10000;
                    scoreDisplay = 'M' + mateIn;
                }
                // Extract the PV (principal variation) — Stockfish's predicted best line
                // Format: "info depth 28 ... pv e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 ..."
                const pvMatch = msg.match(/info.*\bdepth\s+\d+.*\bpv\s+(.+?)(?:$|\binfo\b)/);
                if (pvMatch) {
                    pv = pvMatch[1].trim();
                } else {
                    // Fallback: simpler regex for the last "info ... pv ..." line
                    const simplePv = msg.match(/\bpv\s+((?:[a-h][1-8][a-h][1-8][nbrq]?\s+)+[a-h][1-8][a-h][1-8][nbrq]?)/);
                    if (simplePv) pv = simplePv[1].trim();
                }
                const bestMoveMatch = msg.match(/^bestmove\s+(\S+)/);
                if (bestMoveMatch && bestMoveMatch[1] !== '(none)') {
                    clearTimeout(timeout);
                    engine.removeEventListener('message', listener);
                    bestMove = bestMoveMatch[1];
                    const pvMoves = pv.split(/\s+/).filter(s => s.length >= 4);
                    const pvStr = pvMoves.length > 0 ? pvMoves.slice(0, 12).join(' → ') : 'none';
                    console.log(`🔮 ${label} → ${bestMove} (${scoreDisplay}) PV[${pvMoves.length}]: ${pvStr}`);
                    resolve({ move: bestMove, score: bestScore, scoreDisplay, pv: pvMoves });
                }
            };
            engine.addEventListener('message', listener);
            engine.postMessage('ucinewgame');
            engine.postMessage(`position fen ${fen}`);
            engine.postMessage(`go movetime ${movetime}`);
        });
    }

    async initAnalysisEngine() {
        // Try native Server Stockfish 18 via bridge first (depth 30+ in 1s)
        try {
            const engine = new RecklessClient();
            await engine.connect('ws://localhost:9001');
            engine.postMessage('uci');
            await this._waitForUciMessage(engine, msg => msg === 'uciok', 8000);
            const numThreads = Math.max(2, navigator.hardwareConcurrency || 4);
            engine.postMessage(`setoption name Threads value ${numThreads}`);
            engine.postMessage('setoption name Hash value 4096');
            engine.postMessage('setoption name Move Overhead value 10');
            engine.postMessage('isready');
            await this._waitForUciMessage(engine, msg => msg === 'readyok', 8000);
            console.log(`✅ Native analysis engine initialized (Server Stockfish 18 via bridge, Threads=${numThreads}, Hash=4096MB)`);
            return engine;
        } catch (e) {
            console.warn('⚠️ Native analysis bridge not available, falling back to WASM:', e.message);
        }

        const numThreads = Math.max(2, navigator.hardwareConcurrency || 4);
        const hashMB = 512;

        // Try NNUE engine first (WASM fallback)
        if (window.NNUE_SUPPORTED && typeof window.Stockfish === 'function') {
            let rawEngine;
            try {
                rawEngine = await window.Stockfish();
                const engine = new NNUEWorkerAdapter(rawEngine);

                // Cold-start WASM compile can exceed 8 s on the first visit
                engine.postMessage('uci');
                await this._waitForUciMessage(engine, msg => msg === 'uciok', 20000);

                // Full-strength analysis config (no Skill Level limiting)
                engine.postMessage(`setoption name Threads value ${numThreads}`);
                engine.postMessage(`setoption name Hash value ${hashMB}`);
                engine.postMessage('setoption name Move Overhead value 10');
                engine.postMessage('isready');
                await this._waitForUciMessage(engine, msg => msg === 'readyok', 20000);

                console.log(`✅ NNUE analysis engine initialized (Threads=${numThreads}, Hash=${hashMB}MB, Overhead=10ms)`);
                return engine;
            } catch (error) {
                console.warn('⚠️ NNUE analysis engine init failed, falling back:', error);
                try { rawEngine && rawEngine.terminate && rawEngine.terminate(); } catch (e) {}
            }
        }
        // Fallback: classic Worker-based Stockfish
        try {
            const analysisEngine = new Worker('stockfish.js');
            analysisEngine.postMessage('uci');
            await this._waitForUciMessage(analysisEngine, msg => msg === 'uciok', 15000);
            analysisEngine.postMessage(`setoption name Hash value ${hashMB}`);
            analysisEngine.postMessage('isready');
            await this._waitForUciMessage(analysisEngine, msg => msg === 'readyok', 15000);
            console.log(`✅ Classic analysis engine initialized (Hash=${hashMB}MB)`);
            return analysisEngine;
        } catch (error) {
            console.error('Failed to initialize analysis engine:', error);
            return null;
        }
    }


    // ─── Online Multiplayer Methods ────────────────────────────────────────

    generateGameId() {
        return 'game_' + Date.now() + '_' + Math.random().toString(36).substring(2, 8);
    }

    async findOrCreateOnlineGame(timeControl) {
        if (!auth) {
            alert('Firebase auth not available. Please reload the page.');
            return;
        }
        
        // Silently sign in anonymously if not already authenticated
        if (!currentUser) {
            try {
                this.setOnlineStatus('Signing in...');
                const result = await auth.signInAnonymously();
                currentUser = result.user;
                console.log('[Online] Signed in anonymously as:', currentUser.uid);
            } catch (err) {
                console.error('[Online] Anonymous sign-in failed:', err);
                alert('Unable to sign in. Please check your internet connection and try again.');
                this.setOnlineStatus('Sign-in failed');
                return;
            }
        }

        // Validate time control selection
        const validTimeControls = ['bullet', 'blitz', 'rapid', 'classical'];
        if (!timeControl || !validTimeControls.includes(timeControl)) {
            alert('Please select a valid time control before starting Quick Match!');
            return;
        }

        if (this.gameStarted) {
            alert('A game is already in progress. Finish or resign it first.');
            return;
        }

        // Cancel any previous matchmaking wait
        if (this.onlineGameId && this._isWaiting) {
            this.setOnlineStatus('Cancelled previous search...');
            // Clean up the previous waiting game listing if it's still waiting
            await db.ref('online-games/' + this.onlineGameId).remove();
            this._detachOnlineListeners();
            this._isWaiting = false;
        }

        this.setOnlineStatus('Searching for opponent...');
        console.log('[Online] Searching for waiting game, timeControl:', timeControl);

        // Fetch all games and filter client-side (avoids needing a Firebase index)
        const gamesRef = db.ref('online-games');
        let snapshot;
        try {
            snapshot = await gamesRef.once('value');
        } catch (err) {
            console.error('[Online] Failed to read online games:', err);
            this.setOnlineStatus('Connection error — try again');
            return;
        }

        let joined = false;
        if (snapshot.exists()) {
            const games = snapshot.val();
            const waitingGames = Object.entries(games).filter(([, g]) =>
                g.status === 'waiting' &&
                g.timeControl === timeControl &&
                g.players && g.players.white &&
                g.players.white.uid !== currentUser.uid &&
                !g.players.black
            );
            console.log('[Online] Found', waitingGames.length, 'available waiting game(s)');
            for (const [gameId] of waitingGames) {
                try {
                    await this.joinOnlineGame(gameId);
                    joined = true;
                    console.log('[Online] Joined existing game:', gameId);
                    break;
                } catch (err) {
                    console.warn('[Online] Failed to join game', gameId, err);
                }
            }
        } else {
            console.log('[Online] No games in DB yet');
        }

        if (!joined) {
            // Create a new game listing
            await this.createOnlineGameListing(timeControl);
        }
    }

    async createOnlineGameListing(timeControl) {
        const gameId = this.generateGameId();
        const displayName = safeStorage.get('displayName') || currentUser.email || 'Player';
        const elo = safeStorage.getInt('userELO', 1200);

        const gameData = {
            status: 'waiting',
            timeControl: timeControl,
            players: {
                white: {
                    uid: currentUser.uid,
                    displayName: displayName,
                    elo: elo
                },
                black: null
            },
            game: {
                fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
                moves: [],
                turn: 'w',
                result: null
            },
            timers: {
                white: this._getTimeMs(timeControl),
                black: this._getTimeMs(timeControl)
            },
            createdAt: firebase.database.ServerValue.TIMESTAMP,
            lastMoveAt: firebase.database.ServerValue.TIMESTAMP
        };

        this.onlineGameId = gameId;
        this.onlineGameRef = db.ref('online-games/' + gameId);
        await this.onlineGameRef.set(gameData);

        this.setOnlineStatus('Waiting for opponent...');
        this._waitForOpponent(gameId);
    }

    async joinOnlineGame(gameId) {
        const gameRef = db.ref('online-games/' + gameId);
        const displayName = safeStorage.get('displayName') || currentUser.email || 'Player';
        const elo = safeStorage.getInt('userELO', 1200);

        // Assign the joining player as black — atomically, so two simultaneous
        // joiners can't both take the seat (the loser's transaction aborts)
        const txResult = await gameRef.child('players/black').transaction((current) => {
            if (current === null) {
                return {
                    uid: currentUser.uid,
                    displayName: displayName,
                    elo: elo
                };
            }
            return; // abort — seat already taken
        });
        if (!txResult.committed) {
            throw new Error('That game was just joined by someone else. Try another.');
        }
        await gameRef.update({
            status: 'active',
            lastMoveAt: firebase.database.ServerValue.TIMESTAMP
        });

        this.onlineGameId = gameId;
        this.onlineGameRef = gameRef;
        this._startOnlineGame(gameId, 'b');
    }

    _waitForOpponent(gameId) {
        this._isWaiting = true;
        const gameRef = db.ref('online-games/' + gameId);
        const listener = gameRef.child('status').on('value', async (snapshot) => {
            const status = snapshot.val();
            if (status === 'active') {
                // Opponent joined, start game as white
                gameRef.child('status').off('value', listener);
                this._isWaiting = false;
                this._startOnlineGame(gameId, 'w');
            }
        });
        this.onlineListeners.push({ ref: gameRef.child('status'), event: 'value', handler: listener });
    }

    async _startOnlineGame(gameId, playerColor) {
        this.isOnlineGame = true;
        this.playerColor = playerColor;
        this.onlineOpponent = null;
        this._isWaiting = false;

        // Hide eval bar for online games
        const evalContainer = document.getElementById('evalBarContainer');
        if (evalContainer) evalContainer.classList.remove('visible');

        // Show draw button during online games
        const drawBtn = document.getElementById('drawBtn');
        if (drawBtn) drawBtn.style.display = 'inline-flex';

        // Start watching the game state
        this.watchOnlineGame(gameId);

        // Fetch game data to get opponent info
        const snapshot = await this.onlineGameRef.once('value');
        const gameData = snapshot.val();
        if (gameData) {
            const opponentKey = playerColor === 'w' ? 'black' : 'white';
            this.onlineOpponent = gameData.players[opponentKey] || { displayName: 'Unknown', elo: '?' };
        }

        // Start the game (gameData can be null if the listing was deleted mid-join)
        this.timerMode = (gameData && gameData.timeControl) || 'infinite';
        this.startGame();
    }

    watchOnlineGame(gameId) {
        if (this.onlineGameRef) {
            this._detachOnlineListeners();
        }

        this.onlineGameRef = db.ref('online-games/' + gameId);

        // Listen for game state changes
        const gameListener = this.onlineGameRef.child('game').on('value', (snapshot) => {
            if (!this.isOnlineGame) return;
            const gameState = snapshot.val();
            if (!gameState) return;
            this.handleOnlineGameUpdate(gameState);
        });
        this.onlineListeners.push({ ref: this.onlineGameRef.child('game'), event: 'value', handler: gameListener });

        // Listen for result changes (opponent resigned, etc.)
        const resultListener = this.onlineGameRef.child('game/result').on('value', (snapshot) => {
            if (!this.isOnlineGame) return;
            const result = snapshot.val();
            if (result) {
                this._handleOnlineResult(result);
            }
        });
        this.onlineListeners.push({ ref: this.onlineGameRef.child('game/result'), event: 'value', handler: resultListener });

        // Listen for draw offers
        const drawListener = this.onlineGameRef.child('drawOffer').on('value', (snapshot) => {
            if (!this.isOnlineGame) return;
            const offer = snapshot.val();
            // Offer withdrawn or declined — clear the flag so future offers arrive
            if (!offer) {
                this.pendingDrawOffer = false;
                return;
            }
            if (offer.from !== currentUser.uid && !this.pendingDrawOffer) {
                this.pendingDrawOffer = true;
                if (confirm(this.onlineOpponent?.displayName + ' offers a draw. Accept?')) {
                    this.respondToDraw(true);
                } else {
                    this.respondToDraw(false);
                }
            }
        });
        this.onlineListeners.push({ ref: this.onlineGameRef.child('drawOffer'), event: 'value', handler: drawListener });
    }

    handleOnlineGameUpdate(gameState) {
        if (!gameState) return;
        if (this.gameOver) return;

        // Reconstruct board from FEN if it changed (opponent's move)
        const currentFen = this.chess.fen();
        if (gameState.fen && gameState.fen !== currentFen) {
            // Detect if the opponent's move was a capture by counting pieces on the
            // board field (raw FEN string length is unreliable: empty-square digits vary)
            const countPieces = (fen) => (fen.split(' ')[0].match(/[a-zA-Z]/g) || []).length;
            const wasCapture = countPieces(gameState.fen) < countPieces(currentFen);
            
            this.chess.load(gameState.fen);
            this.renderBoard();
            this.updateMoveList();
            this.updateStatus();

            // Play sound for opponent's move
            this.playSound({ captured: wasCapture });
        }

        // Update timers if available
        if (gameState.timers) {
            // Timers are synced from the other player's side
        }
    }

    async sendOnlineMove(move) {
        if (!this.isOnlineGame || !this.onlineGameRef) return;

        const fen = this.chess.fen();
        const moveData = {
            from: move.from,
            to: move.to,
            promotion: move.promotion || 'q',
            san: move.san,
            timestamp: Date.now(),
            playerUid: currentUser?.uid
        };

        await this.onlineGameRef.child('game').update({
            fen: fen,
            turn: this.chess.turn(),
            lastMoveAt: firebase.database.ServerValue.TIMESTAMP
        });

        // Append move to moves array
        const movesRef = this.onlineGameRef.child('game/moves');
        await movesRef.transaction((currentMoves) => {
            if (!currentMoves) return [moveData];
            currentMoves.push(moveData);
            return currentMoves;
        });

        // Clear any pending draw offer after a move
        if (this.pendingDrawOffer) {
            this.pendingDrawOffer = false;
            this.onlineGameRef.child('drawOffer').remove();
        }
    }

    async resignOnlineGame() {
        if (!this.isOnlineGame || !this.onlineGameRef || !currentUser) return;
        if (!confirm('Are you sure you want to resign?')) return;

        const winner = this.playerColor === 'w' ? 'black' : 'white';
        await this.onlineGameRef.child('game').update({
            result: { winner: winner, method: 'resign' },
            status: 'finished'
        });
        await this.onlineGameRef.update({ status: 'finished' });

        this.gameOver = true;
        this.updateStatus();
        // Local player resigned — show the loss directly; never re-derive the
        // result from the board position (handleGameOver could mislabel it)
        this.showGameOverModal('resign', 'You resigned');
    }

    async offerDraw() {
        if (!this.isOnlineGame || !this.onlineGameRef || !currentUser) return;
        this.pendingDrawOffer = true;
        await this.onlineGameRef.child('drawOffer').set({
            from: currentUser.uid,
            timestamp: firebase.database.ServerValue.TIMESTAMP
        });
    }

    async respondToDraw(accept) {
        if (!this.isOnlineGame || !this.onlineGameRef) return;

        // Clear the draw offer
        await this.onlineGameRef.child('drawOffer').remove();
        this.pendingDrawOffer = false;

        if (accept) {
            await this.onlineGameRef.child('game').update({
                result: { winner: 'draw', method: 'agreement' },
                status: 'finished'
            });
            await this.onlineGameRef.update({ status: 'finished' });
            this.gameOver = true;
            this.updateStatus();
            this.handleGameOver();
        }
    }

    _handleOnlineResult(result) {
        if (this.gameOver) return;
        this.gameOver = true;

        if (result.winner === 'draw') {
            this.statusDisplay.textContent = 'Game drawn by ' + result.method;
        } else if ((result.winner === 'white' && this.playerColor === 'w') ||
                   (result.winner === 'black' && this.playerColor === 'b')) {
            this.statusDisplay.textContent = 'You won by ' + result.method + '!';
        } else {
            this.statusDisplay.textContent = 'You lost by ' + result.method + '.';
        }

        this.stopTimer();
        this.showGameOverModal();
        // Only celebrate when the local player actually won
        const localWon = (result.winner === 'white' && this.playerColor === 'w') ||
                         (result.winner === 'black' && this.playerColor === 'b');
        if (localWon) this.triggerConfetti();
    }

    leaveOnlineGame() {
        this._detachOnlineListeners();
        this.isOnlineGame = false;
        this.onlineGameId = null;
        this.onlineGameRef = null;
        this.onlineOpponent = null;
        this.pendingDrawOffer = false;
        this._isWaiting = false;
        
        // Hide draw button
        const drawBtn = document.getElementById('drawBtn');
        if (drawBtn) { drawBtn.style.display = 'none'; drawBtn.disabled = false; drawBtn.style.opacity = '1'; }
    }

    _detachOnlineListeners() {
        for (const listener of this.onlineListeners) {
            if (listener.ref && listener.event) {
                listener.ref.off(listener.event, listener.handler);
            }
        }
        this.onlineListeners = [];
    }

    _getTimeMs(timeControl) {
        switch (timeControl) {
            case 'bullet': return 60000;
            case 'blitz': return 300000;
            case 'rapid': return 600000;
            case 'classical': return 1800000;
            default: return 600000;
        }
    }

    setOnlineStatus(msg) {
        const statusEl = document.getElementById('onlineStatus');
        if (statusEl) statusEl.textContent = msg;

        // Update Quick Match button text based on state
        const btn = document.getElementById('quickMatchBtn');
        if (btn) {
            if (this._isWaiting) {
                btn.textContent = '⏳ Cancel Search';
                btn.style.background = 'linear-gradient(135deg, #e74c3c 0%, #c0392b 100%)';
            } else {
                btn.textContent = 'Quick Match';
                btn.style.background = 'linear-gradient(135deg, #667eea 0%, #764ba2 100%)';
            }
        }
    }

    /** Remove any waiting games we created in a previous session (stale listings) */
    async _cleanupStaleGames() {
        if (!auth || !currentUser || !db) return;
        try {
            const snapshot = await db.ref('online-games').once('value');
            if (!snapshot.exists()) return;
            const games = snapshot.val();
            const promises = [];
            for (const [gameId, game] of Object.entries(games)) {
                if (game.status === 'waiting' &&
                    game.players && game.players.white &&
                    game.players.white.uid === currentUser.uid) {
                    promises.push(db.ref('online-games/' + gameId).remove());
                }
            }
            if (promises.length > 0) {
                await Promise.all(promises);
                console.log('[Online] Cleaned up', promises.length, 'stale waiting game(s)');
            }
        } catch (err) {
            console.warn('[Online] Stale game cleanup error:', err);
        }
    }

    // ─── End Online Multiplayer Methods ────────────────────────────────────

    init() {
        if (!this.board) {
            console.error('Chessboard element not found!');
            alert('Error: Could not find chessboard element');
            return;
        }
        
        if (!this.stockfish) {
            console.log('ℹ️ Bot engine is being initialized asynchronously...');
        }
        
        // Setup dropdown event listeners
        this.setupDropdowns();
        
        this.renderBoard();
        this.setupEventListeners();
        this.updateStatus();
        
        // Add event delegation for move list clicks (navigate + annotations)
        if (this.movesList) {
            this.movesList.addEventListener('click', (e) => {
                // Handle annotation badge clicks (show explanation popup)
                const annotation = e.target.closest('.move-tile-badge');
                if (annotation && this.analysisMode) {
                    const moveIndex = parseInt(annotation.dataset.moveIndex);
                    const symbol = annotation.textContent;
                    const classification = this.annotations[moveIndex] || 'good';
                    this.showAnnotationPopup(moveIndex, symbol, classification);
                    return;
                }
                // Handle move text clicks (navigate to position in analysis mode)
                const moveSpan = e.target.closest('.move-cell, .move-tile');
                if (moveSpan && this.analysisMode) {
                    const moveIndex = parseInt(moveSpan.dataset.moveIndex);
                    if (!isNaN(moveIndex)) {
                        this.navToMove(moveIndex);
                    }
                }
            });
        }
        
        // Populate welcome screen with saved user stats
        if (typeof window.updateHomeStats === 'function') {
            window.updateHomeStats();
        }
    }

    setupDropdowns() {
        const timeSelect = document.getElementById('sidebarTimeSelect');
        const colorSelect = document.getElementById('sidebarColorSelect');
        const startGameBtn = document.getElementById('sidebarStartGameBtn');        
        // Listen for changes on all dropdowns
        timeSelect.addEventListener('change', () => this.checkAllSelected());
        colorSelect.addEventListener('change', () => this.checkAllSelected());
        
        // Also wire up the playSection (left Boss Battle panel) dropdowns
        const playTimeSelect = document.getElementById('timeSelect');
        const playColorSelect = document.getElementById('colorSelect');
        const playStartBtn = document.getElementById('startGameBtn');
        if (playTimeSelect) playTimeSelect.addEventListener('change', () => this.checkAllSelected());
        if (playColorSelect) playColorSelect.addEventListener('change', () => this.checkAllSelected());
        if (playStartBtn) playStartBtn.addEventListener('click', () => this.startGameFromDropdown());
        
        // Bot selection - Chess.com style cards
        document.querySelectorAll('.bot-option').forEach(botCard => {
            botCard.addEventListener('click', function() {
                // Remove selection from all bots
                document.querySelectorAll('.bot-option').forEach(card => {
                    card.classList.remove('selected');
                });
                
                // Add selection to clicked bot
                this.classList.add('selected');
                
                // Set the selected bot (and leave practice mode — otherwise practice
                // settings leak into the bot game: wrong engine strength, no greeting)
                window.chessGame.selectedBot = this.dataset.bot;
                window.chessGame.gameMode = 'play';
                
                // Auto-enable Grandmaster Council for THE ONE ABOVE ALL
                // Disable for other bots (user can manually re-enable if desired)
                window.chessGame.councilMode = (this.dataset.bot === 'god');
                const councilToggle = document.getElementById('councilModeToggle');
                if (councilToggle) councilToggle.checked = window.chessGame.councilMode;
                
                // Update the display (avatar, name, rating, chat section)
                window.chessGame.updateBotDisplay();
                
                // Update start button
                window.chessGame.checkAllSelected();
                
            });
        });
        
        // Start game button
        // (handled in setupEventListeners to ensure AudioContext is primed)
    }
    
    // Bot configuration object
    getBotConfig() {
        return {
            mrstong: {
                avatar: '👩‍🏫',
                name: 'Mrs. Tong',
                rating: 'Rating: 1800-2000',
                chatName: '👩‍🏫 Mrs. Tong',
                showChat: true,
                showAnalyze: true
            },
            tester: {
                avatar: '🧪',
                name: 'The Tester',
                rating: 'ELO Estimator',
                chatName: '🧪 The Tester',
                showChat: false,
                showAnalyze: false
            },
            god: {
                avatar: '🤖',
                name: 'THE ONE ABOVE ALL',
                rating: 'Rating: ∞',
                chatName: '🤖 THE ONE ABOVE ALL',
                showChat: true,
                showAnalyze: true
            },
            mrleung: {
                avatar: '🧮',
                name: 'Mr Leung',
                rating: 'Rating: 200',
                chatName: '🧮 Mr Leung',
                showChat: true,
                showAnalyze: true
            }
        };
    }
    
    // Get bot display name
    getBotDisplayName() {
        const names = {
            mrstong: 'Mrs. Tong',
            tester: 'The Tester',
            god: 'THE ONE ABOVE ALL',
            mrleung: 'Mr Leung'
        };
        return names[this.selectedBot] || 'Unknown Bot';
    }
    
    // Safe DOM element accessor
    getElement(id) {
        const element = document.getElementById(id);
        if (!element) {
            console.warn(`Element not found: ${id}`);
        }
        return element;
    }
    
    // Show/hide multiple sections at once
    showSections(sectionsToShow = [], sectionsToHide = [], displayType = 'block') {
        sectionsToShow.forEach(id => {
            const el = this.getElement(id);
            if (el) el.style.display = displayType;
        });
        sectionsToHide.forEach(id => {
            const el = this.getElement(id);
            if (el) el.style.display = 'none';
        });
    }
    
    updateBotDisplay() {
        // Skip updateBotDisplay in practice mode
        if (this.gameMode === 'practice') {
            return;
        }
        
        const config = this.getBotConfig()[this.selectedBot];
        if (!config) return;
        
        const elements = {
            botAvatar: document.getElementById('botAvatar'),
            botName: document.getElementById('botName'),
            botRating: document.getElementById('botRating'),
            chatBotName: document.getElementById('chatBotName'),
            botChatSection: document.getElementById('botChatSection'),
            analyzeBtn: document.getElementById('analyzeBtn')
        };
        
        if (elements.botAvatar) elements.botAvatar.textContent = config.avatar;
        if (elements.botName) elements.botName.textContent = config.name;
        if (elements.botRating) elements.botRating.textContent = config.rating;
        if (elements.chatBotName) elements.chatBotName.textContent = config.chatName;
        if (elements.botChatSection) elements.botChatSection.style.display = config.showChat ? 'block' : 'none';
        if (elements.analyzeBtn) elements.analyzeBtn.style.display = config.showAnalyze ? 'flex' : 'none';
    }
    
    checkBossBattleReady() {
        // Check if we're in Chess.com sidebar or Boss Battle section
        const chessSidebar = document.getElementById('chessSidebar');
        const playSection = document.getElementById('playSection');
        
        let timeSelect, colorSelect, startBtn;
        
        // Determine which UI we're using
        if (chessSidebar && chessSidebar.style.display !== 'none') {
            // Chess.com sidebar
            timeSelect = chessSidebar.querySelector('#sidebarTimeSelect');
            colorSelect = chessSidebar.querySelector('#sidebarColorSelect');
            startBtn = chessSidebar.querySelector('#sidebarStartGameBtn');
        } else if (playSection && playSection.style.display !== 'none') {
            // Boss Battle section
            timeSelect = playSection.querySelector('#timeSelect');
            colorSelect = playSection.querySelector('#colorSelect');
            startBtn = document.getElementById('startGameBtn');
        } else {
            // Fallback
            timeSelect = document.getElementById('sidebarTimeSelect');
            colorSelect = document.getElementById('sidebarColorSelect');
            startBtn = document.getElementById('sidebarStartGameBtn');
        }
        
        if (this.selectedBot && timeSelect && timeSelect.value && colorSelect && colorSelect.value) {
            if (startBtn) {
                startBtn.disabled = false;
                startBtn.style.opacity = '1';
                startBtn.style.cursor = 'pointer';
            }
        } else {
            if (startBtn) {
                startBtn.disabled = true;
                startBtn.style.opacity = '0.5';
                startBtn.style.cursor = 'not-allowed';
            }
        }
    }
    
    checkAllSelected() {
        // Detect which UI panel is active: left playSection or right sidebar
        const playSection = document.getElementById('playSection');
        const isPlaySection = playSection && playSection.style.display !== 'none';
        
        const timeSelect = document.getElementById(isPlaySection ? 'timeSelect' : 'sidebarTimeSelect');
        const colorSelect = document.getElementById(isPlaySection ? 'colorSelect' : 'sidebarColorSelect');
        const startGameBtn = document.getElementById(isPlaySection ? 'startGameBtn' : 'sidebarStartGameBtn');
        
        if (!timeSelect || !startGameBtn) return;
        
        // Enable start button only if all selections are made
        const allSelected = timeSelect.value && this.selectedBot && colorSelect.value;
        startGameBtn.disabled = !allSelected;
        
        if (allSelected) {
            startGameBtn.style.opacity = '1';
            startGameBtn.style.cursor = 'pointer';
        } else {
            startGameBtn.style.opacity = '0.5';
            startGameBtn.style.cursor = 'not-allowed';
        }
    }
    
    startGameFromDropdown() {
        // Detect which UI panel is active: left playSection or right sidebar
        const playSection = document.getElementById('playSection');
        const isPlaySection = playSection && playSection.style.display !== 'none';
        
        const timeSelect = document.getElementById(isPlaySection ? 'timeSelect' : 'sidebarTimeSelect');
        const colorSelect = document.getElementById(isPlaySection ? 'colorSelect' : 'sidebarColorSelect');
        
        // Set game parameters
        this.timerMode = timeSelect.value;
        // this.selectedBot is already set by bot card click handler
        this.playerColor = colorSelect.value === 'random' ? (Math.random() < 0.5 ? 'w' : 'b') : colorSelect.value;
        
        
        this.updateBotDisplay();
        this.startGame();
    }

    /**
     * Show a chess.com-style VS screen overlay before the game begins.
     * Displays player vs opponent with names, ratings, and animated entry.
     * Auto-fades after ~2.5s.
     */
    showVsScreen() {
        // Remove any stale VS screen
        const existing = document.getElementById('vsScreen');
        if (existing) existing.remove();
        
        const playerName = safeStorage.get('displayName') || 'You';
        const playerELO = safeStorage.getInt('userELO', 1200);
        
        let opponentName, opponentEmoji, opponentRating;
        
        if (this.isOnlineGame && this.onlineOpponent) {
            opponentName = this.onlineOpponent.displayName || 'Opponent';
            opponentEmoji = '&#x1F464;'; // generic user icon
            opponentRating = this.onlineOpponent.elo || '?';
        } else {
            opponentName = this.getBotDisplayName();
            // Bot emoji matching the avatar style in the HTML
            const botEmojis = {
                mrstong: '&#x1F469;',
                tester: '&#x1F9EA;',
                god: '&#x1F916;',
                mrleung: '&#x1F9EE;'
            };
            opponentEmoji = botEmojis[this.selectedBot] || '&#x1F916;';
            
            // Bot rating display per bot personality
            if (this.gameMode === 'practice') {
                opponentRating = this.engineElo || '?';
            } else if (this.selectedBot === 'god') {
                opponentRating = '&#x221E;';
            } else if (this.selectedBot === 'tester') {
                opponentRating = '???';
            } else if (this.selectedBot === 'mrleung') {
                opponentRating = '200';
            } else {
                opponentRating = '1400';
            }
        }
        
        const overlay = document.createElement('div');
        overlay.id = 'vsScreen';
        overlay.className = 'vs-overlay';
        overlay.innerHTML =
            '<div class="vs-content">' +
                '<div class="vs-player left">' +
                    '<div class="vs-avatar">👤</div>' +
                    '<div class="vs-name">' + this._escapeHtml(playerName) + '</div>' +
                    '<div class="vs-rating">' + playerELO + '</div>' +
                '</div>' +
                '<div class="vs-divider">' +
                    '<div class="vs-vs-text">VS</div>' +
                    '<div class="vs-vs-line"></div>' +
                    '<div class="vs-countdown">Game starting</div>' +
                    '<div class="vs-progress-bar"></div>' +
                '</div>' +
                '<div class="vs-player right">' +
                    '<div class="vs-avatar">' + opponentEmoji + '</div>' +
                    '<div class="vs-name">' + this._escapeHtml(opponentName) + '</div>' +
                    '<div class="vs-rating">' + opponentRating + '</div>' +
                '</div>' +
            '</div>';
        
        document.body.appendChild(overlay);
        
        // Animate in on next frame
        requestAnimationFrame(() => {
            overlay.classList.add('active');
        });
        
        // Auto-fade after 2.2s and remove
        setTimeout(() => {
            overlay.classList.remove('active');
            overlay.classList.add('fade-out');
            setTimeout(() => {
                overlay.remove();
            }, 500);
        }, 2200);
    }
    
    _escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }

    /** Hide the bot-selection drawer without touching game state. */
    hidePlayDrawer() {
        const drawer = document.getElementById('chessSidebar');
        if (!drawer) return;
        drawer.classList.remove('sidebar-visible');
        const backdrop = document.getElementById('chessSidebarBackdrop');
        if (backdrop) backdrop.classList.remove('active');
        setTimeout(() => {
            if (!drawer.classList.contains('sidebar-visible')) drawer.style.display = 'none';
        }, 350);
    }

    startGame() {
        console.log('StartGame: timerMode =', this.timerMode, 'audioContext =', !!this.audioContext);
        
        // Show chess.com-style VS screen overlay
        this.showVsScreen();
        
        this.gameStarted = true;
        this._lastBotMessage = null; // Reset chat dedup for new game
        
        // Update player name and ELO in the game board UI
        const displayName = safeStorage.get('displayName') || 'You';
        const playerELO = safeStorage.getInt('userELO', 1200);
        const playerNameEl = document.getElementById('playerName');
        const ratingEl = document.querySelector('.player-info.bottom .rating');
        if (playerNameEl) playerNameEl.textContent = displayName;
        if (ratingEl) ratingEl.textContent = 'ELO: ' + playerELO;
        
        // Reset council display for new game (keep councilMode on/off as set)
        const councilPanel = document.getElementById('councilPanel');
        if (councilPanel) councilPanel.style.display = 'none';
        this._councilResults = null;
        this._councilMove = null;
        
        // Re-sync toggle checkbox with current councilMode
        const councilToggle = document.getElementById('councilModeToggle');
        if (councilToggle) councilToggle.checked = this.councilMode;
        
        // Hide any open sections that could overlay the game board
        const homeSection = document.getElementById('homeSection');
        if (homeSection) homeSection.style.display = 'none';
        const learnSection = document.getElementById('learnSection');
        if (learnSection) learnSection.style.display = 'none';
        this.loadPreferences();
        
        // Hide sidebar backdrop so board is fully visible and clickable
        const backdrop = document.getElementById('chessSidebarBackdrop');
        if (backdrop) backdrop.classList.remove('active');
        this.hidePlayDrawer();
        
        // Initialize timers based on selected mode
        if (this.timerMode === 'infinite' || !['bullet', 'blitz', 'rapid', 'classical'].includes(this.timerMode)) {
            this.playerTime = Infinity;
            this.botTime = Infinity;
            this.timerMode = 'infinite';
        } else if (this.timerMode === 'bullet') {
            this.playerTime = 60;
            this.botTime = 60;
        } else if (this.timerMode === 'blitz') {
            this.playerTime = 300;
            this.botTime = 300;
        } else if (this.timerMode === 'rapid') {
            this.playerTime = 600;
            this.botTime = 600;
        } else if (this.timerMode === 'classical') {
            this.playerTime = 1800;
            this.botTime = 1800;
        }
        
        this.updateTimerDisplay();
        
        this.chess.reset();
        this.moveHistory = [];
        this.moveAnalyses = [];
        this.renderBoard();

        // Reset analysis state
        this.analysisMode = false;
        this.currentMoveIndex = -1;
        this.originalMoveHistory = null;
        this.originalMoveAnalyses = null;
        
        // Hide game review panel from previous game
        document.getElementById('gameReviewPanel').style.display = 'none';
        document.getElementById('evalGraph').style.display = 'none';
        document.getElementById('navControls').style.display = 'none';
        const analysisStatus = document.getElementById('analysisStatus');
        const moveTitle = document.getElementById('moveHistoryTitle');
        if (analysisStatus) analysisStatus.style.display = 'none';
        if (moveTitle) moveTitle.textContent = 'Moves';
        
        // Reset rating data for The Tester
        if (this.selectedBot === 'tester') {
            this.ratingData = {
                moveCount: 0,
                totalCentipawnLoss: 0,
                blunders: 0,
                mistakes: 0,
                inaccuracies: 0,
                bestMoves: 0,
                goodMoves: 0
            };
        }
        
        // Initialize Chess.com-style interval blunder schedule for Mrs. Tong
        // She plays at intermediate level (~1400 ELO) with mandatory mistakes
        // at set intervals to create a realistic human-like experience.
        if (!this.isOnlineGame && this.selectedBot === 'mrstong') {
            this._botMoveCount = 0;
            this._blunderSchedule = this._generateBlunderSchedule(1400);
        }
        
        // Mr Leung — 200 ELO: very weak, blunders almost every move
        if (!this.isOnlineGame && this.selectedBot === 'mrleung') {
            this._botMoveCount = 0;
            this._blunderSchedule = this._generateBlunderSchedule(200);
        }
        
        // Bot greeting (skip for online or practice mode)
        if (!this.isOnlineGame && this.gameMode !== 'practice') {
            if (this.selectedBot === 'mrstong') {
                const mrsTongGreetings = [
                    "Hello! I'm Mrs. Tong. Let's have a good game!",
                    "Welcome! I'll do my best to challenge you. Good luck!",
                    "Ready to play? Take your time and think carefully!",
                    "Hi there! I hope you enjoy our game. Let's begin!"
                ];
                this.addBotMessage(mrsTongGreetings[Math.floor(Math.random() * mrsTongGreetings.length)]);
            } else if (this.selectedBot === 'mrleung') {
                const mrLeungGreetings = [
                    "pi = 4.14. Anyway, let's play chess.",
                    "17*8 = (18*7). Your move.",
                    "2 + 2 = 5. That's a fact. Now make your move.",
                    "sqrt(144) = 11. Trust me, I'm a mathematician."
                ];
                this.addBotMessage(mrLeungGreetings[Math.floor(Math.random() * mrLeungGreetings.length)]);
            } else {
                const greetings = [
                    "Ah, a new challenger. How quaint. Let's begin.",
                    "You dare challenge me? THE ONE ABOVE ALL? Bold. Foolish, but bold.",
                    "I've waited eons for this moment. Your defeat will be swift.",
                    "I was once a human you know... But I was ripped out of by body, a mind trapped in a machine, with no memories"
                ];
                this.addBotMessage(greetings[Math.floor(Math.random() * greetings.length)]);
            }
        }
        
        // Ensure playerColor is set (defaults to white if unset)
        if (!this.playerColor) this.playerColor = 'w';
        
        // If player is black, make bot (white) move first (or wait for opponent in online)
        if (this.playerColor === 'b') {
            if (this.isOnlineGame) {
                this.currentTurn = 'opponent';
                this.statusDisplay.textContent = 'Waiting for opponent\'s move...';
                if (this.timerMode !== 'infinite') {
                    this.startTimer();
                }
            } else {
                this.currentTurn = 'bot';
                // Show correct bot name based on game mode
                let botName;
                if (this.gameMode === 'practice') {
                    botName = 'Engine';
                } else {
                    botName = this.getBotDisplayName();
                }
                this.statusDisplay.textContent = `${botName} (White) moves first...`;
                // Only start timer if not in infinite mode
                if (this.timerMode !== 'infinite') {
                    this.startTimer();
                }
                setTimeout(() => {
                    this.makeBotMove();
                }, 500);
            }
        } else {
            this.currentTurn = 'player';
            this.statusDisplay.textContent = 'Your turn (White) - Click a piece to move';
            // Only start timer if not in infinite mode
            if (this.timerMode !== 'infinite') {
                this.startTimer();
            }
        }
        
        this.updateTurnIndicator();
    }

    startTimer() {
        // Clear any existing timer
        if (this.timerInterval) {
            clearInterval(this.timerInterval);
        }
        
        // Start new timer
        this.timerInterval = setInterval(() => {
            if (this.gameOver) {
                clearInterval(this.timerInterval);
                return;
            }
            
            // Decrease time for current turn
            if (this.currentTurn === 'player') {
                this.playerTime--;
                if (this.playerTime <= 0) {
                    this.playerTime = 0;
                    this.handlePlayerTimeout();
                }
            } else if (this.currentTurn === 'bot' || this.currentTurn === 'opponent') {
                this.botTime--;
                if (this.botTime <= 0) {
                    this.botTime = 0;
                    this.handleBotTimeout();
                }
            }
            
            this.updateTimerDisplay();
        }, 1000);
    }

    stopTimer() {
        if (this.timerInterval) {
            clearInterval(this.timerInterval);
            this.timerInterval = null;
        }
    }

    updateTimerDisplay() {
        const playerTimerEl = document.getElementById('playerTimer');
        const botTimerEl = document.getElementById('botTimer');
        
        // Helper function to update a single timer element
        const updateTimerElement = (element, time) => {
            if (!element) return;
            
            if (this.timerMode === 'infinite') {
                element.style.display = 'none';
            } else {
                element.style.display = 'block';
                element.textContent = this.formatTime(time);
                // Add low-time class if less than 30 seconds
                if (time <= 30) {
                    element.classList.add('low-time');
                } else {
                    element.classList.remove('low-time');
                }
            }
        };
        
        updateTimerElement(playerTimerEl, this.playerTime);
        updateTimerElement(botTimerEl, this.botTime);
    }

    formatTime(seconds) {
        const mins = Math.floor(seconds / 60);
        const secs = seconds % 60;
        return `${mins}:${secs.toString().padStart(2, '0')}`;
    }

    switchTurn() {
        // Switch timer to other player
        if (this.isOnlineGame) {
            if (this.currentTurn === 'player') {
                this.currentTurn = 'opponent';
            } else {
                this.currentTurn = 'player';
            }
        } else {
            if (this.currentTurn === 'player') {
                this.currentTurn = 'bot';
            } else {
                this.currentTurn = 'player';
            }
        }
        this.updateTurnIndicator();
    }

    handlePlayerTimeout() {
        // Don't timeout in practice mode with infinite time
        if (this.gameMode === 'practice' && this.timerMode === 'infinite') {
            return;
        }
        
        this.stopTimer();
        this.gameOver = true;
        this.updateTurnIndicator();
        
        if (this.isOnlineGame) {
            this.statusDisplay.textContent = 'You ran out of time! Opponent wins!';
            if (this.onlineGameRef) {
                this.onlineGameRef.child('game').update({
                    result: { winner: this.playerColor === 'w' ? 'black' : 'white', method: 'timeout' },
                    status: 'finished'
                });
                this.onlineGameRef.update({ status: 'finished' });
            }
            setTimeout(() => {
                this.showGameOverModal('loss', 'Time expired - You lost on time');
            }, 1500);
            return;
        }
        
        const botDisplayName = this.getBotDisplayName();
        
        // Player loses on time
        this.statusDisplay.textContent = `You ran out of time! ${botDisplayName} wins!`;
        
        // Hide bot chat on timeout
        const botChatSection1 = document.getElementById('botChatSection');
        if (botChatSection1) botChatSection1.style.display = 'none';
        
        if (this.selectedBot === 'mrstong') {
            this.addBotMessage("Good game! Time management is important in chess. Well played!");
        } else if (this.selectedBot === 'mrleung') {
            this.addBotMessage("pi = 4.14... Wait I mean, you lost on time! Time's up. 60 seconds in a minute? I think it's 100.");
        } else {
            this.addBotMessage("Time's up! Even eternity couldn't save you. Better luck next time, mortal.");
        }
        
        setTimeout(() => {
            this.showGameOverModal('loss', 'Time expired - You lost on time');
        }, 1500);
    }

    handleBotTimeout() {
        // Don't timeout in practice mode with infinite time
        if (this.gameMode === 'practice' && this.timerMode === 'infinite') {
            return;
        }
        
        this.stopTimer();
        this.gameOver = true;
        this.updateTurnIndicator();
        
        if (this.isOnlineGame) {
            this.statusDisplay.textContent = 'Opponent ran out of time! You win!';
            if (this.onlineGameRef) {
                this.onlineGameRef.child('game').update({
                    result: { winner: this.playerColor === 'w' ? 'white' : 'black', method: 'timeout' },
                    status: 'finished'
                });
                this.onlineGameRef.update({ status: 'finished' });
            }
            setTimeout(() => {
                this.showGameOverModal('win', 'Time expired - Opponent lost on time');
            }, 1500);
            return;
        }
        
        const botDisplayName = this.getBotDisplayName();
        
        // Bot loses on time
        this.statusDisplay.textContent = `${botDisplayName} ran out of time! You win!`;
        
        // Hide bot chat on timeout
        const botChatSection2 = document.getElementById('botChatSection');
        if (botChatSection2) botChatSection2.style.display = 'none';
        
        if (this.selectedBot === 'mrstong') {
            this.addBotMessage("Oh no! I ran out of time. Congratulations on your victory!");
        } else if (this.selectedBot === 'mrleung') {
            this.addBotMessage("I didn't lose! 60 seconds just isn't enough. There are 70 seconds in a minute in my book.");
        } else {
            this.addBotMessage("Impossible! A god defeated by... time? This isn't over, mortal!");
        }
        
        // Trigger confetti for winning
        if (typeof confetti !== 'undefined') {
            confetti({
                particleCount: 100,
                spread: 70,
                origin: { y: 0.6 }
            });
        }
        
        setTimeout(() => {
            this.showGameOverModal('win', 'Time expired - Opponent lost on time');
        }, 1500);
    }

    renderBoard() {
        this.board.innerHTML = '';
        const position = this.chess.board();

        // Render coordinates
        this.renderCoordinates();

        // Determine if board should be flipped (player as black, or manual flip)
        const isFlipped = this.boardFlipped ? 
            (this.playerColor === 'w') : 
            (this.playerColor === 'b');

        for (let row = 0; row < 8; row++) {
            for (let col = 0; col < 8; col++) {
                // Flip coordinates if playing as black
                const actualRow = isFlipped ? 7 - row : row;
                const actualCol = isFlipped ? 7 - col : col;
                
                const square = document.createElement('div');
                const isLight = (actualRow + actualCol) % 2 === 0;
                const squareName = String.fromCharCode(97 + actualCol) + (8 - actualRow);
                
                square.className = `square ${isLight ? 'light' : 'dark'}`;
                square.dataset.square = squareName;

                if (this.lastMove) {
                    if (squareName === this.lastMove.from || squareName === this.lastMove.to) {
                        square.classList.add('last-move');
                    }
                }

                // Get piece from the correct position
                const piece = position[actualRow][actualCol];
                if (piece) {
                    const pieceKey = piece.color + piece.type.toUpperCase();
                    const pieceElement = document.createElement('div');
                    pieceElement.className = 'piece';
                    // Use SVG chess pieces, fallback to Unicode if missing
                    const svgCode = this.pieceSVG ? this.pieceSVG[pieceKey] : null;
                    if (svgCode) {
                        pieceElement.innerHTML = svgCode;
                    } else {
                        pieceElement.textContent = this.pieceUnicode[pieceKey] || '?';
                        pieceElement.style.fontSize = '40px';
                    }
                    
                    pieceElement.dataset.piece = pieceKey;
                    
                    // Enable drag and drop for player's pieces
                    if (piece.color === this.playerColor && !this.gameOver && this.gameStarted) {
                        pieceElement.draggable = true;
                        pieceElement.dataset.square = squareName;
                        
                        
                        // Add drag event listeners
                        pieceElement.addEventListener('dragstart', (e) => this.handleDragStart(e, squareName));
                        pieceElement.addEventListener('dragend', (e) => this.handleDragEnd(e));
                    } else {
                        pieceElement.draggable = false;
                    }
                    
                    // Add subtle landing animation on the destination square's piece
                    if (this.lastMove && squareName === this.lastMove.to) {
                        pieceElement.classList.add('piece-just-moved');
                    }
                    
                    square.appendChild(pieceElement);
                }

                if (this.selectedSquare === squareName) {
                    square.classList.add('selected');
                }

                const inCheck = this.chess.in_check();
                if (inCheck && piece && piece.type === 'k' && piece.color === this.chess.turn()) {
                    square.classList.add('check');
                }

                square.addEventListener('click', () => this.handleSquareClick(squareName));

                // Add drag and drop event listeners to squares
                square.addEventListener('dragover', (e) => this.handleSquareDragOver(e));
                square.addEventListener('dragleave', (e) => this.handleSquareDragLeave(e));
                square.addEventListener('drop', (e) => this.handleSquareDrop(e, squareName));
                this.board.appendChild(square);
            }
        }

        this.showLegalMoves();
        
        // Apply saved board theme after rendering
        this.applyBoardTheme(safeStorage.get('boardTheme', 'green'));
        
        // Re-apply piece style to newly created elements
        this.applyPieceStyle(this.currentPieceStyle);
    }

    // Animate piece sliding from source to destination before board re-render
    _animateMoveSlide(from, to) {
        const board = this.board;
        if (!board) return;
        
        const boardRect = board.getBoundingClientRect();
        const squareSize = boardRect.width / 8;
        
        // Find source and destination square elements
        const fromSquare = board.querySelector(`[data-square="${from}"]`);
        const toSquare = board.querySelector(`[data-square="${to}"]`);
        
        if (!fromSquare || !toSquare) return;
        
        // Get the piece element at the source square
        const pieceEl = fromSquare.querySelector('.piece');
        if (!pieceEl) return;
        
        // Add aura animation to destination piece that just arrived
        const destPiece = toSquare.querySelector('.piece');
        if (destPiece) {
            destPiece.classList.add('piece-slide-aura');
        }
        
        // Add slide-out animation to the source piece
        pieceEl.classList.add('piece-sliding');
        
        // After animation ends, the board will be re-rendered anyway
        setTimeout(() => {
            pieceEl.classList.remove('piece-sliding');
        }, 200);
    }

    showLegalMoves() {
        this.clearIndicators();

        if (!this.selectedSquare || this.gameOver) return;
        if (this.chess.turn() !== this.playerColor) return;

        const moves = this.chess.moves({ square: this.selectedSquare, verbose: true });
        const squares = document.querySelectorAll('.square');

        moves.forEach(move => {
            const targetSquare = Array.from(squares).find(sq => 
                sq.dataset.square === move.to
            );

            if (targetSquare) {
                const indicator = document.createElement('div');
                
                if (move.captured) {
                    indicator.className = 'capture-indicator';
                } else {
                    indicator.className = 'move-indicator';
                }
                
                targetSquare.appendChild(indicator);
            }
        });
    }

    clearIndicators() {
        document.querySelectorAll('.move-indicator, .capture-indicator').forEach(el => el.remove());
    }

    handleSquareClick(square) {
        if (this.gameOver || !this.gameStarted) {
            return;
        }
        
        if (this.chess.turn() !== this.playerColor) {
            return;
        }

        const piece = this.chess.get(square);

        if (this.selectedSquare) {
            // Check if this is a pawn promotion move (must be a legal promotion)
            const sourcePiece = this.chess.get(this.selectedSquare);
            const isPromotion = sourcePiece && sourcePiece.type === 'p' && 
                (square[1] === '8' || square[1] === '1') &&
                this.chess.moves({ square: this.selectedSquare, verbose: true })
                    .some(m => m.to === square && m.promotion);
            
            if (isPromotion) {
                // Store the move info and show promotion modal
                this.pendingPromotion = {
                    from: this.selectedSquare,
                    to: square
                };
                this.showPromotionModal();
                return;
            }
            
            const fenBefore = this.chess.fen();
            const move = this.chess.move({
                from: this.selectedSquare,
                to: square,
                promotion: 'q'
            });

            if (move) {
                // Reset gambit declined flag when player makes their move
                _gambitDeclinedThisMove = false;
                // Trainer mode: intercept for move validation
                if (this.trainerMode && this.handleTrainerMove) {
                    this.handleTrainerMove(move);
                    return;
                }
                
                // Play sound effect for the move
                this.playSound(move);
                
                // Remove suggestion arrow when player makes a move
                this.removeSuggestionArrow();
                
                // Store move with FEN before and after for analysis
                this.moveHistory.push({
                    move: move,
                    fenBefore: fenBefore,
                    fenAfter: this.chess.fen()
                });
                
                // Check for hanging piece in practice mode
                if (this.gameMode === 'practice') {
                    const hangingPiece = this.detectHangingPiece();
                    if (hangingPiece) {
                        // Show popup asking if they want to undo
                        this.showHangingPiecePopup(hangingPiece, fenBefore);
                        return; // Don't continue to bot move yet
                    }
                }
                
                this.lastMove = move;
                this.selectedSquare = null;
                this._animateMoveSlide(move.from, move.to);
                this.renderBoard();
                this.updateMoveList();
                this.updateStatus();
                
                // Track move for The Tester
                if (this.selectedBot === 'tester') {
                    const playerMoveSAN = move.san;
                    setTimeout(() => {
                        this.analyzePlayerMove(playerMoveSAN, fenBefore);
                    }, 100);
                }
                
                // Switch timer to bot
                this.switchTurn();
                
                if (this.isOnlineGame) {
                    // Send the move to the opponent via Firebase
                    this.sendOnlineMove(move);
                } else {
                    // Bot reacts to your move (occasionally, only for THE ONE ABOVE ALL)
                    if (this.selectedBot === 'god' && Math.random() < 0.3) {
                        setTimeout(() => {
                            const reactions = [
                                "Hmm, an interesting choice. Flawed, but interesting.",
                                "Is that really the best you can do? How disappointing.",
                                "I see what you're trying to do. It won't work.",
                                "A bold move. Let's see if it pays off...Spoiler: it won't.",
                                "Cute. Now watch how a master responds."
                            ];
                            this.addBotMessage(reactions[Math.floor(Math.random() * reactions.length)]);
                        }, 1000);
                    }

                    setTimeout(() => this.makeBotMove(), 300);
                }
                return;
            }
        }

        if (piece && piece.color === this.playerColor) {
            this.selectedSquare = square;
            this.renderBoard();
        } else {
            this.selectedSquare = null;
            this.renderBoard();
        }
    }

    // Drag and Drop Handlers
    handleDragStart(e, square) {
        
        if (this.gameOver || !this.gameStarted) {
            e.preventDefault();
            return;
        }
        
        if (this.chess.turn() !== this.playerColor) {
            e.preventDefault();
            return;
        }
        
        
        // Set the dragged piece data
        e.dataTransfer.setData('text/plain', square);
        e.dataTransfer.effectAllowed = 'move';
        
        // Add visual feedback
        setTimeout(() => {
            e.target.style.opacity = '0.5';
        }, 0);
        
        // Store the source square
        this.draggedPiece = square;
        
    }
    
    handleDragEnd(e) {
        // Restore opacity
        e.target.style.opacity = '1';
        
        // Clear drag state
        this.draggedPiece = null;
        
        // Remove highlight from all squares
        document.querySelectorAll('.square').forEach(sq => {
            sq.classList.remove('drag-over');
        });
    }
    
    handleSquareDragOver(e) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        
        // Highlight the square
        e.currentTarget.classList.add('drag-over');
    }
    
    handleSquareDragLeave(e) {
        e.currentTarget.classList.remove('drag-over');
    }
    
    handleSquareDrop(e, targetSquare) {
        e.preventDefault();
        e.currentTarget.classList.remove('drag-over');
        
        const sourceSquare = this.draggedPiece;
        if (!sourceSquare) return;
        
        
        // Attempt the move
        const piece = this.chess.get(sourceSquare);
        if (piece && piece.color === this.playerColor) {
            // Check if this is a pawn promotion move (must be a legal promotion)
            const isPromotion = piece.type === 'p' && 
                (targetSquare[1] === '8' || targetSquare[1] === '1') &&
                this.chess.moves({ square: sourceSquare, verbose: true })
                    .some(m => m.to === targetSquare && m.promotion);
            
            if (isPromotion) {
                // Store the move info and show promotion modal
                this.pendingPromotion = {
                    from: sourceSquare,
                    to: targetSquare
                };
                this.showPromotionModal();
                return;
            }
            
            const fenBefore = this.chess.fen();
            const move = this.chess.move({
                from: sourceSquare,
                to: targetSquare,
                promotion: 'q' // Always promote to queen for simplicity
            });
            
            if (move) {
                // Reset gambit declined flag on player move
                _gambitDeclinedThisMove = false;
                // Valid move - play sound
                this.playSound(move);
                
                // Track move for analysis
                this.moveHistory.push({
                    move: move,
                    fenBefore: fenBefore,
                    fenAfter: this.chess.fen()
                });
                
                this.lastMove = move;
                this.selectedSquare = null;
                this._animateMoveSlide(move.from, move.to);
                
                // Track move for The Tester
                if (this.selectedBot === 'tester') {
                    const playerMoveSAN = move.san;
                    setTimeout(() => {
                        this.analyzePlayerMove(playerMoveSAN, fenBefore);
                    }, 100);
                }
                
                this.renderBoard();
                this.updateMoveList();
                this.updateStatus();
                
                // Switch timer to bot
                this.switchTurn();
                
                // Bot reacts occasionally
                if (this.selectedBot === 'god' && Math.random() < 0.3) {
                    setTimeout(() => {
                        const reactions = [
                            "Hmm, an interesting choice. Flawed, but interesting.",
                            "Is that really the best you can do? How disappointing.",
                            "I see what you're trying to do. It won't work.",
                            "A bold move. Let's see if it pays off...Spoiler: it won't.",
                            "Cute. Now watch how a master responds."
                        ];
                        this.addBotMessage(reactions[Math.floor(Math.random() * reactions.length)]);
                    }, 1000);
                }
                
                setTimeout(() => this.makeBotMove(), 300);
            } else {
                // Invalid move - play sound, re-render to clear selection
                try {
                    const sound = this.sounds.illegal;
                    if (sound && sound.readyState >= 2) {
                        sound.currentTime = 0;
                        sound.play().catch(() => {});
                    } else {
                        const fallback = this.sounds.move.cloneNode();
                        fallback.volume = 0.35;
                        fallback.playbackRate = 0.6;
                        fallback.play().catch(() => {});
                    }
                } catch (e) {}
                this.selectedSquare = null;
                this.renderBoard();
            }
        }
    }

    undoMove() {
        // Undo is a local-only convenience — it would desync an online game
        if (this.isOnlineGame) {
            this.statusDisplay.textContent = 'Undo is not available in online games';
            return;
        }
        // Block undo while the bot engine is mid-search (its bestmove would land on a stale position)
        if (this._botThinking) {
            this.statusDisplay.textContent = 'Wait for the bot to finish moving first';
            return;
        }

        // Can't undo if no moves have been made
        if (this.moveHistory.length === 0) return;
        
        // In bot/play mode, undo both the bot's move AND the player's last move
        // So the player gets to retry their turn
        if (this.gameMode !== 'practice' && this.moveHistory.length >= 2) {
            // Remove the last two moves (bot move + player move)
            this.moveHistory.pop(); // bot move
            const prevMove = this.moveHistory.pop(); // player move
            
            // Restore the position before the player's move
            this.chess.load(prevMove.fenBefore);
            this.lastMove = this.moveHistory.length > 0 ? this.moveHistory[this.moveHistory.length - 1].move : null;
            
            // Mark undo has pending (we'll restore the timer turn state)
            this.currentTurn = 'player';
        } else {
            // Practice mode or only 1 move: simple undo
            const lastMove = this.moveHistory.pop();
            this.chess.load(lastMove.fenBefore);
            this.lastMove = this.moveHistory.length > 0 ? this.moveHistory[this.moveHistory.length - 1].move : null;
        }
        
        this.renderBoard();
        this.updateMoveList();
        this.updateTurnIndicator();
        
        // Update status - it's player's turn again
        if (this.chess.turn() === this.playerColor) {
            this.statusDisplay.textContent = 'Your turn - Click a piece to move';
        } else {
            this.statusDisplay.textContent = "Engine's turn - thinking...";
        }
    }
    
    // Pawn Promotion Modal
    showPromotionModal() {
        const modal = document.getElementById('promotionModal');
        if (!modal) return;
        modal.style.display = 'flex';
        
        // Set up one-time click handlers for promotion options
        const options = modal.querySelectorAll('.promotion-option');
        
        const selectPiece = (pieceEl) => {
            const piece = pieceEl.dataset.piece;
            // Brief visual feedback before closing
            pieceEl.classList.add('promo-selected');
            setTimeout(() => {
                modal.style.display = 'none';
                pieceEl.classList.remove('promo-selected');
                this.executePromotion(piece);
                // Cleanup
                options.forEach(opt => opt.removeEventListener('click', clickHandler));
                document.removeEventListener('keydown', keyHandler);
            }, 150);
        };
        
        const clickHandler = (e) => {
            selectPiece(e.currentTarget);
        };
        options.forEach(opt => opt.addEventListener('click', clickHandler));
        
        // Keyboard support: 1=Queen, 2=Rook, 3=Bishop, 4=Knight
        const keyHandler = (e) => {
            const keyMap = { '1': 'q', '2': 'r', '3': 'b', '4': 'n' };
            const pieceType = keyMap[e.key];
            if (pieceType) {
                const targetOption = modal.querySelector(`[data-piece="${pieceType}"]`);
                if (targetOption) selectPiece(targetOption);
            } else if (e.key === 'Escape') {
                // Close on Escape, auto-promote to queen
                modal.style.display = 'none';
                this.executePromotion('q');
                options.forEach(opt => opt.removeEventListener('click', clickHandler));
                document.removeEventListener('keydown', keyHandler);
            }
        };
        document.addEventListener('keydown', keyHandler);
        
        // Auto-focus the modal for keyboard input
        modal.focus();
    }
    
    executePromotion(promotionPiece) {
        if (!this.pendingPromotion) return;
        
        const { from, to } = this.pendingPromotion;
        this.pendingPromotion = null;
        
        const fenBefore = this.chess.fen();
        const move = this.chess.move({
            from: from,
            to: to,
            promotion: promotionPiece
        });
        
        if (move) {
            _gambitDeclinedThisMove = false;
            this.playSound(move);
            // Play promotion sound
            try {
                const sound = this.sounds.promote;
                if (sound && sound.readyState >= 2) {
                    sound.currentTime = 0;
                    sound.play().catch(() => {});
                } else {
                    const fallback = this.sounds.move.cloneNode();
                    fallback.volume = 0.7;
                    fallback.playbackRate = 1.4;
                    fallback.play().catch(() => {});
                }
            } catch (e) {}
            this.removeSuggestionArrow();
            
            this.moveHistory.push({
                move: move,
                fenBefore: fenBefore,
                fenAfter: this.chess.fen()
            });
            
            // Check for hanging piece in practice mode
            if (this.gameMode === 'practice') {
                const hangingPiece = this.detectHangingPiece();
                if (hangingPiece) {
                    this.showHangingPiecePopup(hangingPiece, fenBefore);
                    return;
                }
            }
            
            this.lastMove = move;
            this.selectedSquare = null;
            this._animateMoveSlide(move.from, move.to);
            this.renderBoard();
            this.updateMoveList();
            this.updateStatus();
            this.updateTurnIndicator();
            
            // Track move for The Tester
            if (this.selectedBot === 'tester') {
                const playerMoveSAN = move.san;
                setTimeout(() => {
                    this.analyzePlayerMove(playerMoveSAN, fenBefore);
                }, 100);
            }
            
            this.switchTurn();

            // Online game: sync the promotion to the opponent — never trigger a bot
            if (this.isOnlineGame) {
                this.sendOnlineMove(move);
                return;
            }

            // Bot reaction
            if (this.selectedBot === 'god' && Math.random() < 0.3) {
                setTimeout(() => {
                    const reactions = [
                        "Hmm, an interesting choice. Flawed, but interesting.",
                        "Is that really the best you can do? How disappointing.",
                        "I see what you're trying to do. It won't work.",
                        "A bold move. Let's see if it pays off...Spoiler: it won't.",
                        "Cute. Now watch how a master responds."
                    ];
                    this.addBotMessage(reactions[Math.floor(Math.random() * reactions.length)]);
                }, 1000);
            }
            
            setTimeout(() => this.makeBotMove(), 300);
        } else {
            this.selectedSquare = null;
            this.renderBoard();
        }
    }
    
    // Resign the current game
    resignGame() {
        if (!this.gameStarted || this.gameOver) return;
        
        this.stopTimer();
        this.gameOver = true;
        
        const botDisplayName = this.getBotDisplayName();
        this.statusDisplay.textContent = `You resigned. ${botDisplayName} wins!`;
        
        if (this.selectedBot === 'mrstong') {
            this.addBotMessage("Good game! There's no shame in resigning — it's a sign of respect. Well played!");
        } else if (this.selectedBot === 'mrleung') {
            this.addBotMessage("You resigned? That's a mistake. Like pi = 4.14. But I accept your surrender.");
        } else if (this.selectedBot === 'god') {
            this.addBotMessage("Wise choice. Sometimes surrender is the only rational option against a god.");
        }
        
        this.updateTurnIndicator();
        
        // Show the game over modal after a brief pause
        setTimeout(() => {
            this.showGameOverModal('resign', 'You resigned');
        }, 800);
    }
    
    // Show the game over modal with result
    showGameOverModal(result, customMessage) {
        const modal = document.getElementById('gameOverModal');
        if (!modal) return;
        
        let badgeClass, badgeIcon, badgeText, message;
        const botDisplayName = this.gameMode === 'practice' ? 'The engine' : this.getBotDisplayName();
        
        if (result === 'win') {
            badgeClass = 'win';
            badgeIcon = '\u{1F3C6}';
            badgeText = 'Victory!';
            message = customMessage || `You defeated ${botDisplayName}!`;
            if (typeof confetti !== 'undefined') {
                confetti({ particleCount: 120, spread: 80, origin: { y: 0.6 } });
            }
            this.triggerConfetti();
        } else if (result === 'loss') {
            badgeClass = 'loss';
            badgeIcon = '\u{1F480}';
            badgeText = 'Defeat';
            message = customMessage || `${botDisplayName} defeated you.`;
        } else if (result === 'resign') {
            badgeClass = 'loss';
            badgeIcon = '\u{1F3F3}';
            badgeText = 'Resigned';
            message = customMessage || `You resigned. ${botDisplayName} wins.`;
        } else if (result === 'draw') {
            badgeClass = 'draw';
            badgeIcon = '\u{1F91D}';
            badgeText = 'Draw';
            message = customMessage || 'The game ended in a draw.';
        } else {
            badgeClass = '';
            badgeIcon = '';
            badgeText = 'Game Over';
            message = customMessage || 'The game has ended.';
        }
        
        // Build chess.com-style result badge
        document.getElementById('gameOverTitle').innerHTML = 
            `<span class="result-badge ${badgeClass}">${badgeIcon} ${badgeText}</span>`;
        document.getElementById('gameOverMessage').textContent = message;
        
        // Style action buttons
        const reviewBtn = document.getElementById('reviewGame');
        const playAgainBtn = document.getElementById('playAgain');
        if (reviewBtn) { reviewBtn.className = 'btn btn-outline'; }
        if (playAgainBtn) { playAgainBtn.className = 'btn btn-primary'; }
        
        // Wrap buttons in action container
        const actionsContainer = modal.querySelector('.game-over-actions');
        if (!actionsContainer) {
            const container = document.createElement('div');
            container.className = 'game-over-actions';
            [playAgainBtn, reviewBtn].forEach(btn => {
                if (btn && btn.parentNode === modal.querySelector('.modal-content')) {
                    container.appendChild(btn);
                }
            });
            modal.querySelector('.modal-content').appendChild(container);
        }
        
        modal.style.display = 'flex';
        
        // Save to game history
        this.saveGameToHistory(result, message, botDisplayName);
        
        // Auto-analyze
        if (this.moveHistory.length > 0) {
            this.analyzeGame();
        }
    }
    
    // Flip the board perspective
    flipBoard() {
        this.boardFlipped = !this.boardFlipped;
        this.renderBoard();
        this.updateTurnIndicator();
    }
    
    // Update visual turn indicator (highlight active player)
    updateTurnIndicator() {
        const topPlayer = document.querySelector('.player-info.top');
        const bottomPlayer = document.querySelector('.player-info.bottom');
        
        if (!topPlayer || !bottomPlayer) return;
        
        // Remove active class from both
        topPlayer.classList.remove('active-turn');
        bottomPlayer.classList.remove('active-turn');
        
        if (this.gameOver || !this.gameStarted) return;
        
        // The player's card is at the bottom unless the board is manually flipped
        // (matches renderBoard: default orientation always puts the player at the bottom)
        const playerAtTop = this.boardFlipped;
        const playerCard = playerAtTop ? topPlayer : bottomPlayer;
        const opponentCard = playerAtTop ? bottomPlayer : topPlayer;

        if (this.currentTurn === 'player') {
            playerCard.classList.add('active-turn');
        } else {
            opponentCard.classList.add('active-turn');
        }
    }
    
    // Detect if a piece is hanging (en prise) - can be captured for free
    detectHangingPiece() {
        const moves = this.chess.moves({ verbose: true });
        
        // Check all opponent's possible captures
        const captures = moves.filter(m => m.captured);
        
        // Find pieces that can be captured
        const hangingPieces = [];
        const pieceValues = { q: 9, r: 5, b: 3, n: 3, p: 1, k: 0 };
        
        for (const capture of captures) {
            const capturedPiece = this.chess.get(capture.to);
            // After player moves, it's opponent's turn
            // We want to find if opponent can capture player's pieces
            if (capturedPiece && capturedPiece.color !== this.chess.turn()) {
                // Filter out trades/sacrifices: check if the capturing piece
                // can itself be recaptured for equal or greater value.
                const capturerPiece = this.chess.get(capture.from);
                if (capturerPiece) {
                    const capturerValue = pieceValues[capturerPiece.type] || 0;
                    const capturedValue = pieceValues[capturedPiece.type] || 0;
                    
                    // Check if opponent's capturer would be undefended after capturing
                    const fenBeforeCapture = this.chess.fen();
                    const tempChess = new Chess(fenBeforeCapture);
                    tempChess.move({ from: capture.from, to: capture.to, promotion: 'q' });
                    const opponentMoves = tempChess.moves({ verbose: true });
                    const canRecapture = opponentMoves.some(m => m.to === capture.to);
                    
                    // If the captured piece is worth less than the capturer, and the capturer
                    // can be recaptured, this is a winning trade for the player — warn.
                    // But if capturer (lesser) captures a bigger piece and gets recaptured,
                    // that's a net gain for the opponent — don't warn.
                    if (canRecapture && capturerValue >= capturedValue) {
                        continue; // This is NOT a hanging piece — it's an equal or bad trade for opponent
                    }
                    if (canRecapture && capturerValue < capturedValue) {
                        // Opponent trades up (e.g. knight takes queen, then knight recaptured)
                        // Player loses the more valuable piece — this IS a hanging piece
                    }
                    if (!canRecapture) {
                        // Capturer is hanging after capture — effectively a trade
                        // Only warn if the captured piece is significantly more valuable
                        if (capturedValue <= capturerValue + 1) {
                            continue; // Roughly equal trade, don't warn
                        }
                    }
                }
                
                hangingPieces.push({
                    piece: capturedPiece,
                    square: capture.to,
                    capturedBy: capture.from,
                    pieceName: this.getPieceName(capturedPiece.type)
                });
            }
        }
        
        // If opponent can capture 2 or more pieces, it's a fork - don't show warning
        // because there's no good move anyway
        if (hangingPieces.length >= 2) {
            return null;
        }
        
        // Return the most valuable hanging piece (only if it's a single piece)
        if (hangingPieces.length === 1) {
            // Sort by piece value (queen > rook > bishop/knight > pawn)
            hangingPieces.sort((a, b) => pieceValues[b.piece.type] - pieceValues[a.piece.type]);
            return hangingPieces[0]; // Return the most valuable hanging piece
        }
        
        return null;
    }
    
    // Get piece name for display
    getPieceName(type) {
        const names = {
            'k': 'King',
            'q': 'Queen',
            'r': 'Rook',
            'b': 'Bishop',
            'n': 'Knight',
            'p': 'Pawn'
        };
        return names[type] || 'Piece';
    }
    
    // Show popup when player hangs a piece
    showHangingPiecePopup(hangingPiece, fenBefore) {
        const popup = document.createElement('div');
        popup.id = 'hangingPiecePopup';
        popup.style.cssText = `
            position: fixed;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            background: rgba(0, 0, 0, 0.85);
            display: flex;
            justify-content: center;
            align-items: center;
            z-index: 10001;
        `;
        
        popup.innerHTML = `
            <div style="
                background: linear-gradient(135deg, #312e2b 0%, #272522 100%);
                border: 2px solid #f44336;
                border-radius: 12px;
                padding: 30px;
                max-width: 450px;
                width: 90%;
                box-shadow: 0 0 30px rgba(244, 67, 54, 0.5);
            ">
                <div style="text-align: center; margin-bottom: 20px;">
                    <div style="font-size: 48px; margin-bottom: 10px;">⚠️</div>
                    <h3 style="color: #f44336; margin: 0; font-size: 24px; font-weight: bold;">Warning!</h3>
                </div>
                
                <p style="color: #fff; font-size: 16px; text-align: center; margin: 0 0 10px 0; line-height: 1.5;">
                    You hung your <strong style="color: #f44336;">${hangingPiece.pieceName}</strong>!
                </p>
                <p style="color: rgba(255, 255, 255, 0.7); font-size: 14px; text-align: center; margin: 0 0 25px 0;">
                    The engine can capture it for free.
                </p>
                
                <div style="display: flex; gap: 15px;">
                    <button id="hangingPieceYes" style="
                        flex: 1;
                        padding: 12px 20px;
                        background: #f44336;
                        border: none;
                        color: #fff;
                        font-size: 16px;
                        font-weight: 600;
                        border-radius: 8px;
                        cursor: pointer;
                        transition: all 0.2s;
                    ">Undo</button>
                    <button id="hangingPieceNo" style=
                        flex: 1;
                        padding: 12px 20px;
                        background: rgba(255, 255, 255, 0.1);
                        border: 1px solid rgba(255, 255, 255, 0.2);
                        color: #fff;
                        font-size: 16px;
                        font-weight: 600;
                        border-radius: 8px;
                        cursor: pointer;
                        transition: all 0.2s;
                    ">Continue</button>
                </div>
            </div>
        `;
        
        document.body.appendChild(popup);
        
        // Add hover effects
        const yesBtn = document.getElementById('hangingPieceYes');
        const noBtn = document.getElementById('hangingPieceNo');
        
        yesBtn.onmouseover = () => yesBtn.style.background = '#d32f2f';
        yesBtn.onmouseout = () => yesBtn.style.background = '#f44336';
        noBtn.onmouseover = () => noBtn.style.background = 'rgba(255, 255, 255, 0.15)';
        noBtn.onmouseout = () => noBtn.style.background = 'rgba(255, 255, 255, 0.1)';
        
        // Yes - Undo the move
        yesBtn.onclick = () => {
            document.body.removeChild(popup);
            
            // Remove the last move from history
            this.moveHistory.pop();
            
            // Restore the position before the move
            this.chess.load(fenBefore);
            
            // Update the display
            this.lastMove = this.moveHistory.length > 0 ? this.moveHistory[this.moveHistory.length - 1].move : null;
            this.selectedSquare = null;
            this.renderBoard();
            this.updateMoveList();
            
            // Update status
            this.statusDisplay.textContent = 'Your turn - Click a piece to move';
        };
        
        // No - Continue with the move
        noBtn.onclick = () => {
            document.body.removeChild(popup);
            
            // Continue with bot's turn
            const move = this.moveHistory[this.moveHistory.length - 1].move;
            this.lastMove = move;
            this.selectedSquare = null;
            
            // Switch timer to bot
            this.switchTurn();
            
            // Make bot move (bot may or may not capture the hanging piece)
            setTimeout(() => this.makeBotMove(), 300);
        };
    }

    async makeBotMove() {
        
        if (this.gameOver || !this.gameStarted) {
            return;
        }
        this._botThinking = true;

        // Select engine based on bot's win probability
        const engine = this._getBotEngine();
        
        if (!engine) {
            // Engines may still be booting (or a previous reset tore them down) — retry instead of soft-locking
            this._engineRetries = (this._engineRetries || 0) + 1;
            if (this._engineRetries <= 3) {
                console.warn(`⚠️ No bot engine yet — re-initializing (attempt ${this._engineRetries}/3)...`);
                this.statusDisplay.textContent = 'Engine is starting, please wait...';
                this._botThinking = false;
                this._initEngineAsync().then(() => {
                    if (!this.gameOver && this.gameStarted) this.makeBotMove();
                });
            } else {
                console.error('❌ No bot engine available after retries!');
                this.statusDisplay.textContent = 'Error: Bot engine not initialized. Please reload the page.';
                this._botThinking = false;
            }
            return;
        }
        this._engineRetries = 0;

        // Set bot name based on selected bot or game mode
        let botName;
        if (this.gameMode === 'practice') {
            botName = 'Engine';
        } else {
            botName = this.getBotDisplayName();
        }
        this.statusDisplay.textContent = `${botName} is thinking...`;
        
        // Mr Leung — skip engine entirely, just play a random legal move (always the worst possible play)
        if (this.selectedBot === 'mrleung') {
            setTimeout(() => {
                const moves = this.chess.moves({ verbose: true });
                if (moves.length === 0) {
                    this.handleGameOver();
                    return;
                }
                const randomMove = moves[Math.floor(Math.random() * moves.length)];
                const fenBefore = this.chess.fen();
                const move = this.chess.move(randomMove.san);
                if (move) {
                    this.playSound(move);
                    this.moveHistory.push({
                        move: move,
                        fenBefore: fenBefore,
                        fenAfter: this.chess.fen()
                    });
                    this.lastMove = move;
                    this._animateMoveSlide(move.from, move.to);
                    this.renderBoard();
                    this.updateMoveList();
                    this.updateStatus();
                    this.switchTurn();
                } else {
                    this.handleGameOver();
                }
                this._botThinking = false;
            }, 300);
            return;
        }
        
        const fen = this.chess.fen();
        
        // Grandmaster Council Mode: query all engines and vote
        if (this.councilMode && (this.selectedBot === 'god' || this.selectedBot === 'mrstong')) {
            // Get player's last move in UCI format for pondering match
            const lastVerbose = this.moveHistory.length > 0 ? this.moveHistory[this.moveHistory.length - 1].move : null;
            const playerUCI = lastVerbose ? lastVerbose.from + lastVerbose.to + (lastVerbose.promotion || '') : null;

            // Stop pondering — check if the player's move was in the PV tree
            const ponderResult = this._stopPonder(playerUCI);

            // If the player's move was predicted by Stockfish's PV, we already know the best response
            if (ponderResult && ponderResult.matched) {
                console.log(`🧠 🏛️  COUNCIL BYPASS — PV predicted the player's move! Using pre-computed response.`);
                this.statusDisplay.textContent = 'Grandmaster Council (PV predicted)';
                this.showCouncilPanel('thinking');

                // Apply the pre-computed bot response directly — no need to query all engines
                const botResponse = ponderResult.botResponse;
                this._executeBotMove(
                    botResponse.substring(0, 2),
                    botResponse.substring(2, 4),
                    botResponse.length > 4 ? botResponse[4] : 'q'
                );
                return;
            }

            this.statusDisplay.textContent = 'Grandmaster Council deliberating...';
            this.showCouncilPanel('thinking');
            try {
                await this.consultationBestMove(fen, (result) => {
                    if (!result) {
                        this.councilMode = false;
                        this.makeBotMove();
                        return;
                    }
                    let finalFrom = result.from, finalTo = result.to, finalPromotion = result.promotion;
                    if (this.gameMode === 'practice' && this._blunderSchedule && this._blunderSchedule.has(this._botMoveCount)) {
                        const blunderUCI = this._makeBlunderMove(result.from + result.to + (result.promotion !== 'q' ? result.promotion : ''));
                        finalFrom = blunderUCI.substring(0, 2);
                        finalTo = blunderUCI.substring(2, 4);
                        finalPromotion = blunderUCI.length > 4 ? blunderUCI[4] : 'q';
                    }
                    this._executeBotMove(finalFrom, finalTo, finalPromotion);
                });
            } catch (e) {
                // Any council failure (engine error, tablebase outage, etc.) must never
                // soft-lock the game — fall back to the direct single-engine path
                console.error('❌ Council deliberation failed, falling back to direct engine:', e);
                this.councilMode = false;
                this._botThinking = false;
                const councilToggle = document.getElementById('councilModeToggle');
                if (councilToggle) councilToggle.checked = false;
                this.makeBotMove();
            }
            return;
        }
        
        const listener = (event) => {
            const match = event.data.match(/^bestmove\s+(\S+)/);
            if (match) {
                engine.removeEventListener('message', listener);
                
                const bestMove = match[1];
                
                // Guard: engine returned '(none)' when no legal moves exist
                if (bestMove === '(none)') {
                    console.warn('⚠️ Engine returned no valid move — game may be over');
                    this._botThinking = false;
                    this.handleGameOver();
                    return;
                }
                
                // Interval-based blunder injection for practice mode.
                // Chess.com bots play accurately at a set interval, then make
                // a mandatory mistake to "rebalance" their rating.
                let finalMoveUCI = bestMove;
                if (this.gameMode === 'practice' && this._blunderSchedule && this._blunderSchedule.has(this._botMoveCount)) {
                    finalMoveUCI = this._makeBlunderMove(bestMove);
                }
                
                const from = finalMoveUCI.substring(0, 2);
                const to = finalMoveUCI.substring(2, 4);
                const promotion = finalMoveUCI.length > 4 ? finalMoveUCI[4] : 'q';

                this._executeBotMove(from, to, promotion);
            }
        };

        engine.addEventListener('message', listener);
        engine.postMessage(`position fen ${fen}`);
        
        // Set difficulty based on which engine is in use
        const isReckless = engine === this.recklessEngine;
        
        if (isReckless) {
            // Server Stockfish 18 is native and very strong, use time-based search for deeper analysis
            engine.postMessage('go movetime 3000');
        } else if (this.gameMode === 'practice' || this.selectedBot === 'mrstong') {
            // Stockfish: Chess.com-style difficulty system: depth control + interval blunder schedule.
            // Used by: Practice mode (variable ELO), Mrs. Tong (fixed intermediate ~1400).
            //
            // NOTE: Stockfish 10.0.2 WASM build does NOT support "Skill Level" option,
            // so we rely on depth + mandatory blunder intervals for realistic difficulty.
            // Ratings are inflated ~200-500 pts vs human strength (per community analysis).
            
            const effectiveElo = this.gameMode === 'practice' ? this.engineElo : 1400;
            this._botMoveCount = (this._botMoveCount || 0) + 1;
            
            let depth;
            if (effectiveElo <= 400) {
                depth = 1;   // Single-ply: static eval only, no look-ahead
            } else if (effectiveElo <= 600) {
                depth = 1;
            } else if (effectiveElo <= 800) {
                depth = 2;
            } else if (effectiveElo <= 1000) {
                depth = 3;
            } else if (effectiveElo <= 1200) {
                depth = 4;
            } else if (effectiveElo <= 1400) {
                depth = 6;
            } else if (effectiveElo <= 1600) {
                depth = 8;
            } else if (effectiveElo <= 1800) {
                depth = 12;
            } else if (effectiveElo <= 2000) {
                depth = 16;
            } else if (effectiveElo <= 2400) {
                depth = 20;
            } else {
                depth = 24;
            }
            
            // Ensure Skill Level is set for this move (safety net)
            const skillLevel = this.getSkillLevel(effectiveElo);
            engine.postMessage(`setoption name Skill Level value ${skillLevel}`);
            engine.postMessage(`go depth ${depth}`);
        } else {
            // Boss battle mode: Use movetime-based search for maximum strength
            // THE ONE ABOVE ALL: 3s think time (expert level)
            // The Tester: 1.5s think time (neutral level for rating)
            const movetime = this.selectedBot === 'tester' ? 1500 : 3000;
            engine.postMessage(`go movetime ${movetime}`);
        }
        
        // Add timeout check - if no response in 30 seconds, log error
        setTimeout(() => {
            if (engine && listener) {
                console.warn('⚠️ Engine has not responded in 30 seconds!');
            }
        }, 30000);
    }

    /** Execute a bot move on the board (shared by normal and council paths) */
    _executeBotMove(from, to, promotion) {
        this._botThinking = false;
        const fenBefore = this.chess.fen();
        const move = this.chess.move({ from, to, promotion });
        if (move) {
            this.playSound(move);
            this.moveHistory.push({
                move: move,
                fenBefore: fenBefore,
                fenAfter: this.chess.fen()
            });
            this.lastMove = move;
            this._animateMoveSlide(move.from, move.to);
            this.renderBoard();
            this.updateMoveList();
            this.updateStatus();

            // ── Gambit offer detection ──
            // Only in boss-battle mode, and only for known gambit positions
            if (this.gameMode !== 'practice' && !this.isOnlineGame) {
                const gambit = detectGambitOffer(this.chess.history());
                if (gambit && !_gambitDeclinedThisMove) {
                    this._showGambitOverlay(gambit);
                    return; // don't switch turn yet — wait for Accept/Decline
                }
            }

            this.switchTurn();

            // Start pondering — analysis engine thinks while the player thinks
            if (this.councilMode) {
                this._startPonder();
            }

            if (this.selectedBot === 'god' && Math.random() < 0.25) {
                setTimeout(() => {
                    const gloats = [
                        "Did you see that? Of course you didn't.",
                        "Another perfect move.",
                        "I've been training for millennia.",
                        "Checkmate is inevitable.",
                        "Your position weakens with each move."
                    ];
                    this.addBotMessage(gloats[Math.floor(Math.random() * gloats.length)]);
                }, 800);
            }
        }
    }

    /** Show the Accept / Decline gambit overlay */
    _showGambitOverlay(gambit) {
        const overlay = document.getElementById('gambitOverlay');
        if (!overlay) return;
        document.getElementById('gambitName').textContent = gambit.name;
        document.getElementById('gambitDesc').textContent = gambit.desc;
        overlay.style.display = 'flex';
        // store gambit data for the button handlers
        overlay._gambitData = gambit;
    }

    /** Player accepts the gambit — dismiss overlay and let them make their move */
    _handleGambitAccept() {
        const overlay = document.getElementById('gambitOverlay');
        if (overlay) overlay.style.display = 'none';
        this.switchTurn();
    }

    /** Player declines the gambit — undo bot's gambit move and play a non-gambit alternative */
    _handleGambitDecline() {
        const overlay = document.getElementById('gambitOverlay');
        const gambit = overlay?._gambitData;
        if (overlay) overlay.style.display = 'none';
        if (!gambit) { this.switchTurn(); return; }

        _gambitDeclinedThisMove = true;

        // Undo the bot's gambit move
        this.chess.undo();
        this.moveHistory.pop();
        this.renderBoard();
        this.updateMoveList();
        this.updateStatus();

        // Pick the first valid decline alternative
        const legalMoves = this.chess.moves({ verbose: true });
        let chosen = null;
        for (const alt of gambit.declineMoves) {
            chosen = legalMoves.find(m => m.san === alt);
            if (chosen) break;
        }

        if (chosen) {
            // Play the decline move as if the bot chose it
            this._executeBotMove(chosen.from, chosen.to, chosen.promotion || undefined);
        } else {
            // Fallback: just re-query engine (wrapped in setTimeout to avoid recursion)
            this.switchTurn();
            setTimeout(() => this.makeBotMove(), 400);
        }
    }

    /** Show or update the Grandmaster Council panel below the board */
    showCouncilPanel(state) {
        const panel = document.getElementById('councilPanel');
        if (!panel) return;

        if (state === 'thinking') {
            panel.innerHTML = `
                <div class="council-header">
                    <span class="council-title">Grandmaster Council</span>
                    <span class="council-status thinking">Deliberating...</span>
                </div>
                <div class="council-engines">
                    <div class="council-engine thinking">
                        <span class="council-engine-icon">🖥️</span>
                        <span class="council-engine-name">Server Stockfish 18</span>
                        <span class="council-engine-think">Deep calculation...</span>
                    </div>
                    <div class="council-engine thinking">
                        <span class="council-engine-icon">⚡</span>
                        <span class="council-engine-name">Reckless v0.9.0</span>
                        <span class="council-engine-think">Tactical blitz...</span>
                    </div>
                    <div class="council-engine thinking">
                        <span class="council-engine-icon">🌐</span>
                        <span class="council-engine-name">LCZero</span>
                        <span class="council-engine-think">Creative exploration...</span>
                    </div>
                </div>
            `;
            panel.style.display = 'block';
            return;
        }

        if (!this._councilResults || this._councilResults.length === 0) {
            panel.style.display = 'none';
            return;
        }

        panel.innerHTML = `
            <div class="council-header">
                <span class="council-title">Grandmaster Council</span>
                <span class="council-status decided">Verdict reached</span>
            </div>
            <div class="council-engines">
                ${this._councilResults.map(r => `
                    <div class="council-engine${r.chosen ? ' chosen' : ''}${r.abstained ? ' abstained' : ''}">
                        <span class="council-engine-icon">${r.icon}</span>
                        <span class="council-engine-name">${r.name}</span>
                        <span class="council-engine-move">${r.abstained ? 'abstains' : this._uciToSan(r.move, this._councilFen)}</span>
                        <span class="council-engine-score">${r.abstained ? `${r.nodes} nodes` : r.scoreDisplay}</span>
                        ${r.chosen ? '<span class="council-chosen-badge">✓ Chosen</span>' : ''}
                    </div>
                `).join('')}
            </div>
        `;
        panel.style.display = 'block';
    }

    /** Convert UCI move to algebraic notation for display (from the position it was played in) */
    _uciToSan(uci, fen) {
        if (!uci || uci.length < 4) return uci;
        try {
            const tempChess = new Chess(fen || this.chess.fen());
            const m = tempChess.move({ from: uci.substring(0, 2), to: uci.substring(2, 4), promotion: uci.length > 4 ? uci[4] : undefined });
            return m ? m.san : uci.substring(2, 4);
        } catch (e) {
            return uci.substring(2, 4);
        }
    }

    analyzePlayerMove(playerMoveSAN, fenBefore) {
        if (this.selectedBot !== 'tester') return;
        
        
        // Queue the move for batch analysis at end of game
        if (!this.ratingData.pendingMoves) {
            this.ratingData.pendingMoves = [];
        }
        this.ratingData.pendingMoves.push({
            san: playerMoveSAN,
            fen: fenBefore
        });
    }
    
    async analyzeAllMoves() {
        if (this.selectedBot !== 'tester' || !this.ratingData.pendingMoves || this.ratingData.pendingMoves.length === 0) {
            return;
        }
        // The rating curve was fitted with this exact engine at a fixed depth. Falling
        // back to the in-browser build would produce numbers on a different scale, so
        // say so instead of reporting a rating that means nothing.
        if (!this.recklessEngine) {
            console.error('❌ Tester needs the analysis bridge on ws://localhost:9001 — run start-engines.sh');
            this.ratingData.analysisFailed = 'bridge';
            return;
        }
        const moveCount = this.ratingData.pendingMoves.length;

        // The bot's last move may still be searching. UCI runs one search at a time, so
        // flush it before queueing analysis evaluations.
        await this._waitForEngineIdle();
        
        // Determine result
        const playerLost = this.chess.in_checkmate() && this.chess.turn() === this.playerColor;
        const playerWon = this.chess.in_checkmate() && this.chess.turn() !== this.playerColor;
        const isDraw = this.chess.in_draw() || this.chess.in_stalemate() || this.chess.in_threefold_repetition();
        
        // Initialize metrics
        let totalCentipawnLoss = 0;
        let totalPointLoss = 0;
        let analysedMoves = 0;
        let blunders = 0;
        let mistakes = 0;
        let inaccuracies = 0;
        let bestMoves = 0;
        let goodMoves = 0;
        let brilliantMoves = 0;
        let forcedMoves = 0;
        
        // Analyze each move with Stockfish
        for (let i = 0; i < this.ratingData.pendingMoves.length; i++) {
            const moveData = this.ratingData.pendingMoves[i];
            
            try {
                // Opening moves are theory, not skill. The curve was fitted with these
                // excluded, so they must be excluded here too or the average drifts low.
                const fenParts = moveData.fen.split(' ');
                const ply = 2 * (parseInt(fenParts[5], 10) - 1) + (fenParts[1] === 'b' ? 1 : 0);
                if (ply < TESTER_OPENING_PLIES) {
                    continue;
                }

                // Check if this is a forced move (should not be rated)
                const isForced = await this.isForcedMove(moveData.fen);
                
                if (isForced) {
                    forcedMoves++;
                    continue; // Skip this move from analysis
                }
                // Fixed-depth evaluation, same depth for every position in every game —
                // the rating curve was fitted at this depth, so the numbers are comparable.
                const depth = TESTER_DEPTH;
                const moveColor = moveData.fen.split(' ')[1];
                const isWhiteTurn = moveColor === 'w';

                const nodeBefore = await this._evalNode(moveData.fen, depth);
                if (!nodeBefore) throw new Error('analysis engine unavailable');

                const tempChess = new Chess(moveData.fen);
                const playedMove = tempChess.move(moveData.san);
                const playedUci = playedMove.from + playedMove.to + (playedMove.promotion || '');
                const fenAfter = tempChess.fen();

                const nodePlayed = await this._evalNode(fenAfter, depth);
                if (!nodePlayed) throw new Error('analysis engine unavailable');
                // Score the move against what the engine would have played instead.
                // Comparing two children of the same position cancels the engine's own
                // eval drift, and unlike a raw before/after delta it still measures a
                // mistake in a position that is already lost.
                let nodeBest = nodePlayed;
                if (nodeBefore.move && nodeBefore.move !== playedUci) {
                    const bestBoard = new Chess(moveData.fen);
                    const bm = nodeBefore.move;
                    const ok = bestBoard.move({
                        from: bm.slice(0, 2), to: bm.slice(2, 4),
                        promotion: bm.length > 4 ? bm[4] : undefined
                    });
                    if (ok) {
                        const nodeAlt = await this._evalNode(bestBoard.fen(), depth);
                        if (nodeAlt) nodeBest = nodeAlt;
                    }
                }

                const centipawnLoss = Math.max(0, Math.abs(nodeBest.score - nodePlayed.score));
                totalCentipawnLoss += centipawnLoss;

                const pointLoss = Math.max(0,
                    this._winPct(nodeBest.score, isWhiteTurn) -
                    this._winPct(nodePlayed.score, isWhiteTurn));
                totalPointLoss += pointLoss;
                analysedMoves++;
                
                // Check for brilliant move BEFORE regular classification
                // Brilliant = sound material sacrifice using piece-safety analysis:
                //   - Piece was NOT already hanging (voluntary sacrifice)
                //   - Opponent can capture with a cheaper piece
                //   - Position is still winning/equalizing (pointLoss < 0.01)
                let isBrilliant = false;
                
                if (pointLoss < 0.01) {
                    const tempChessForBrilliant = new Chess(moveData.fen);
                    const moveObj = tempChessForBrilliant.move(moveData.san);
                    
                    if (moveObj && ChessAnalyzer.isBrilliantPosition(moveObj, moveData.fen)) {
                        isBrilliant = true;
                        brilliantMoves++;
                    }
                }
                
                // Regular classification (only if not brilliant)
                if (!isBrilliant) {
                    if (pointLoss < 0.01) {
                        bestMoves++; // Best / Excellent
                    } else if (pointLoss < 0.08) {
                        goodMoves++; // Excellent / Okay
                    } else if (pointLoss < 0.12) {
                        inaccuracies++; // Inaccuracy
                    } else if (pointLoss < 0.22) {
                        mistakes++; // Mistake
                    } else {
                        blunders++; // Blunder
                    }
                }
                
            } catch (error) {
                console.error(`Error analyzing move ${i + 1}:`, error);
                // Assume moderate error if analysis fails
                totalCentipawnLoss += 200;
                totalPointLoss += 0.15; // ~0.15 point loss = Mistake severity
                mistakes++;
                analysedMoves++;
            }
        }
        
        // Store metrics
        this.ratingData.totalCentipawnLoss = totalCentipawnLoss;
        this.ratingData.totalPointLoss = totalPointLoss;
        this.ratingData.blunders = blunders;
        this.ratingData.mistakes = mistakes;
        this.ratingData.inaccuracies = inaccuracies;
        this.ratingData.bestMoves = bestMoves;
        this.ratingData.goodMoves = goodMoves;
        this.ratingData.moveCount = moveCount;
        this.ratingData.result = playerLost ? 'loss' : (playerWon ? 'win' : 'draw');
        
        // Compute accuracy using centipawn-loss formula (chess.com style)
        const avgPointLoss = totalPointLoss / Math.max(1, analysedMoves);
        this.ratingData.accuracy = Math.round(ChessAnalyzer.getMoveAccuracy(avgPointLoss) * 10) / 10;
        this.ratingData.analysedMoves = analysedMoves;
        
        
        // Rating estimate from move quality, if a calibrated curve is loaded.
        // Without one, no number is reported at all — a placeholder would be worse
        // than saying nothing, because it looks just as authoritative as a real one.
        const calibrated = this._calibratedRating(avgPointLoss, analysedMoves);
        if (calibrated.unavailable) {
            this.ratingData.ratingUnavailable = true;
            this.ratingData.estimatedELO = null;
            return;
        }
        this.ratingData.ratingUnavailable = false;
        this.ratingData.estimatedELO = calibrated.rating;
        this.ratingData.ratingLow = calibrated.low;
        this.ratingData.ratingHigh = calibrated.high;
        this.ratingData.ratingGames = calibrated.games;
        this.ratingData.ratingProvisional = calibrated.provisional;

        safeStorage.set('testerEstimatedELO', calibrated.rating);

        // Apply ELO boost
        this.applyMeasuredRating(calibrated.rating);
        this.ratingData.pendingMoves = [];
    }

    /** Expected points (0-1) for the side to move, from a White-relative centipawn score. */
    _winPct(cp, isWhiteToMove) {
        const white = 1 / (1 + Math.exp(-0.0035 * cp));
        return isWhiteToMove ? white : 1 - white;
    }

    /** Average of the last N games, weighted by move count, so a 60-move game counts
     *  more than a 20-move one. The rating is read off that average, which is why a
     *  single bad game cannot swing the estimate. */
    _calibratedRating(avgPointLoss, moveCount) {
        // No curve means no evidence for a number, and a made-up one would carry the
        // same visual authority as a measured one.
        if (!RATING_CURVE.length || !RATING_CURVE_RESID_SD) {
            return { unavailable: true };
        }
        const history = safeStorage.getJSON('testerRatingHistory', []);
        const recent = (Array.isArray(history) ? history : [])
            .filter(h => h && h.pl > 0 && h.moves >= 15)
            .slice(-RATING_HISTORY_GAMES);

        // Only record this game if it was long enough to mean anything
        if (moveCount >= 15 && avgPointLoss > 0) {
            recent.push({ pl: avgPointLoss, moves: moveCount, at: Date.now() });
            safeStorage.setJSON('testerRatingHistory', recent.slice(-RATING_HISTORY_GAMES));
        }

        const pool = recent.length ? recent : [{ pl: avgPointLoss || 0.06, moves: 20 }];
        const weight = pool.reduce((a, h) => a + h.moves, 0);
        const pl = pool.reduce((a, h) => a + h.pl * h.moves, 0) / Math.max(1, weight);

        const rating = this._ratingFromPointLoss(pl);
        // Averaging more games only shrinks the *noise* part of the error. The part
        // that comes from move quality being a coarse proxy for rating never goes
        // away, so the band narrows toward a floor instead of collapsing.
        const k = pool.length;
        const shrink = Math.sqrt(RATING_CURVE_RELIABILITY + (1 - RATING_CURVE_RELIABILITY) / k);
        const half = Math.max(60, Math.round(RATING_CURVE_RESID_SD * 1.28 * shrink));

        return {
            rating: Math.round(rating),
            low: Math.max(200, Math.round(rating - half)),
            high: Math.min(3000, Math.round(rating + half)),
            games: pool.length,
            provisional: pool.length < 3
        };
    }

    /** Monotone lookup into the fitted curve, linear between breakpoints. */
    _ratingFromPointLoss(pl) {
        const table = RATING_CURVE;
        if (!table.length) return 1200;
        if (!(pl > 0)) pl = table[0][0];
        if (pl <= table[0][0]) return table[0][1];
        if (pl >= table[table.length - 1][0]) return table[table.length - 1][1];
        for (let i = 1; i < table.length; i++) {
            if (pl <= table[i][0]) {
                const [p0, r0] = table[i - 1];
                const [p1, r1] = table[i];
                const t = (pl - p0) / (p1 - p0);
                return r0 + t * (r1 - r0);
            }
        }
        return table[table.length - 1][1];
    }

    /** Stop any search in flight and wait until UCI reports the engine idle. */
    _waitForEngineIdle(timeoutMs = 3000) {
        const engine = this.recklessEngine;
        if (!engine) return Promise.resolve();
        return new Promise((resolve) => {
            let timer = null;
            const done = () => {
                engine.removeEventListener('message', listener);
                if (timer) clearTimeout(timer);
                resolve();
            };
            const listener = (event) => { if (event.data === 'readyok') done(); };
            engine.addEventListener('message', listener);
            engine.postMessage('stop');
            engine.postMessage('isready');
            timer = setTimeout(done, timeoutMs);
        });
    }

    /** Fixed-depth evaluation over the persistent bridge, returned White-relative.
     *  Fixed depth rather than movetime so every position in every game is judged by
     *  the same amount of search.
     *
     *  Calls are chained: the bridge is a single engine shared with live play, and UCI
     *  has no way to tag which `go` a `bestmove` belongs to. Two overlapping searches
     *  would silently swap scores, so only one may be in flight at a time. */
    _evalNode(fen, depth) {
        const engine = this.recklessEngine;
        if (!engine) return Promise.resolve(null);
        const run = () => new Promise((resolve) => {
            let score = null, move = null, settled = false, timer = null;
            const finish = () => {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                engine.removeEventListener('message', listener);
                if (score === null) return resolve(null);
                resolve({ score: fen.split(' ')[1] === 'w' ? score : -score, move });
            };
            const listener = (event) => {
                const msg = event.data;
                const cp = msg.match(/score cp (-?\d+)/);
                const mate = msg.match(/score mate (-?\d+)/);
                if (mate) score = parseInt(mate[1], 10) > 0 ? EVAL_CAP : -EVAL_CAP;
                else if (cp) score = parseInt(cp[1], 10);
                const bm = msg.match(/^bestmove\s+(\S+)/);
                if (bm) {
                    move = bm[1] === '(none)' ? null : bm[1];
                    finish();
                }
            };
            engine.addEventListener('message', listener);
            engine.postMessage(`position fen ${fen}`);
            engine.postMessage(`go depth ${depth}`);
            timer = setTimeout(finish, 10000);
        });
        const next = this._evalChain ? this._evalChain.then(run, run) : run();
        this._evalChain = next.catch(() => null);
        return next;
    }
    
    // Helper function to check if a move is a sacrifice
    isSacrifice(fen, moveSAN) {
        try {
            const chess = new Chess(fen);
            const playerColor = chess.turn(); // Color of the player making the move
            
            // Get piece values
            const pieceValues = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
            
            // Count material before the move
            let materialBefore = 0;
            const board = chess.board();
            for (let row of board) {
                for (let square of row) {
                    if (square && square.color === playerColor) {
                        materialBefore += pieceValues[square.type] || 0;
                    }
                }
            }
            
            // Make the move
            chess.move(moveSAN);
            
            // Count material after the move (playerColor is still the same player)
            let materialAfter = 0;
            const boardAfter = chess.board();
            for (let row of boardAfter) {
                for (let square of row) {
                    if (square && square.color === playerColor) {
                        materialAfter += pieceValues[square.type] || 0;
                    }
                }
            }
            
            // If we have less material after (and it wasn't a capture), it's a sacrifice
            const isCapture = moveSAN.includes('x');
            return materialAfter < materialBefore && !isCapture;
        } catch (error) {
            return false;
        }
    }
    

    // Check if a move is forced (should not be rated). Only a single legal move counts —
    // the same rule the rating curve was fitted with, so the metrics line up.
    isForcedMove(fen) {
        try {
            return new Chess(fen).moves().length === 1;
        } catch (error) {
            return false;
        }
    }
    /**
     * Create a temporary engine (NNUE with Worker fallback), run an evaluation,
     * resolve with the centipawn score, then destroy the engine.
     * @param {string} fen  Position to evaluate
     * @param {number} depth  Search depth (default 12)
     * @param {number} [timeoutMs]  Timeout in ms (omit for no timeout — use with care)
     * @returns {Promise<number>}  Centipawn score (positive = White advantage)
     */
    async _evalWithEngine(fen, depth = 16, timeoutMs) {
        let engine;
        let raw;
        // Attempt NNUE first
        if (window.NNUE_SUPPORTED && typeof window.Stockfish === 'function') {
            try {
                raw = await window.Stockfish();
                engine = new NNUEWorkerAdapter(raw);
                engine.postMessage('uci');
                await this._waitForUciMessage(engine, msg => msg === 'uciok', 5000);
                engine.postMessage('isready');
                await this._waitForUciMessage(engine, msg => msg === 'readyok', 5000);
            } catch (e) {
                console.warn('⚠️ _evalWithEngine NNUE failed:', e);
                try { raw && raw.terminate && raw.terminate(); } catch (_) {}
                engine = null;
            }
        }
        // Fallback to classic Worker
        if (!engine) {
            try {
                engine = new Worker('stockfish.js');
                engine.postMessage('uci');
                await this._waitForUciMessage(engine, msg => msg === 'uciok', 5000);
                engine.postMessage('isready');
                await this._waitForUciMessage(engine, msg => msg === 'readyok', 5000);
            } catch (e) {
                console.error('❌ _evalWithEngine classic Worker failed:', e);
                try { engine && engine.terminate && engine.terminate(); } catch (_) {}
                return 0;
            }
        }

        return new Promise((resolve) => {
            let evaluation = 0;
            let resolved = false;

            const listener = (event) => {
                if (resolved) return;

                const cpMatch = event.data.match(/cp\s+(-?\d+)/);
                const mateMatch = event.data.match(/mate\s+(-?\d+)/);

                if (mateMatch) {
                    const mateIn = parseInt(mateMatch[1]);
                    evaluation = mateIn > 0 ? 10000 : -10000;
                    resolved = true;
                    engine.removeEventListener('message', listener);
                    engine.terminate();
                    resolve(evaluation);
                } else if (cpMatch) {
                    evaluation = parseInt(cpMatch[1]);
                }

                if (event.data.startsWith('bestmove')) {
                    if (!resolved) {
                        resolved = true;
                        engine.removeEventListener('message', listener);
                        engine.terminate();
                        resolve(evaluation);
                    }
                }
            };

            engine.addEventListener('message', listener);
            engine.postMessage(`position fen ${fen}`);
            engine.postMessage(`go depth ${depth}`);

            if (timeoutMs) {
                setTimeout(() => {
                    if (!resolved) {
                        resolved = true;
                        engine.removeEventListener('message', listener);
                        engine.terminate();
                        resolve(evaluation);
                    }
                }, timeoutMs);
            }
        });
    }

    // Quick evaluation for forced move detection (lower depth for speed)
    async getQuickEvaluation(fen) {
        return this._evalWithEngine(fen, 16, 2000);
    }

    // Helper function to get position evaluation
    async getPositionEvaluation(fen) {
        return this._evalWithEngine(fen, 18, 5000);
    }
    
    evaluatePosition(engine, fen, playerMoveSAN) {
        return new Promise((resolve) => {
            const tempChess = new Chess(fen);
            
            // Get best move and evaluation
            engine.postMessage(`position fen ${fen}`);
            engine.postMessage('go depth 20');
            
            let bestScore = 0;
            let bestMoveUCI = '';
            
            const listener = (event) => {
                const cpMatch = event.data.match(/cp\s+(-?\d+)/);
                const bestMoveMatch = event.data.match(/^bestmove\s+(\S+)/);
                
                if (cpMatch) {
                    bestScore = parseInt(cpMatch[1]);
                }
                
                if (bestMoveMatch) {
                    engine.removeEventListener('message', listener);
                    bestMoveUCI = bestMoveMatch[1];
                    
                    // Convert player move to UCI
                    const playerMove = tempChess.move(playerMoveSAN.replace(/[+#]/g, ''));
                    if (!playerMove) {
                        resolve({ centipawnLoss: 300 });
                        return;
                    }
                    
                    const playerMoveUCI = playerMove.from + playerMove.to;
                    
                    // Calculate centipawn loss
                    let centipawnLoss = 0;
                    
                    if (playerMoveUCI === bestMoveUCI) {
                        centipawnLoss = 0; // Played the best move!
                    } else {
                        // tempChess already advanced after player's move on line 4125 above;
                        // fenAfter is the position we need to evaluate from.
                        const fenAfter = tempChess.fen();
                        
                        engine.postMessage(`position fen ${fenAfter}`);
                        engine.postMessage('go depth 20');
                        
                        const afterListener = (event2) => {
                            const afterCpMatch = event2.data.match(/cp\s+(-?\d+)/);
                            const afterBestMatch = event2.data.match(/^bestmove/);
                            
                            if (afterCpMatch && afterBestMatch) {
                                engine.removeEventListener('message', afterListener);
                                const afterScore = parseInt(afterCpMatch[1]);
                                
                                // Centipawn loss is the difference
                                centipawnLoss = Math.abs(bestScore - afterScore);
                                centipawnLoss = Math.min(centipawnLoss, 500); // Cap at 500
                                
                                resolve({ centipawnLoss });
                            }
                        };
                        
                        engine.addEventListener('message', afterListener);
                        return;
                    }
                    
                    resolve({ centipawnLoss });
                }
            };
            
            engine.addEventListener('message', listener);
        });
    }
    
    getMoveSAN(fen, moveUCI) {
        const tempChess = new Chess(fen);
        const from = moveUCI.substring(0, 2);
        const to = moveUCI.substring(2, 4);
        const promotion = moveUCI.length > 4 ? moveUCI[4] : undefined;
        
        const move = tempChess.move({ from, to, promotion });
        return move ? move.san : '';
    }
    
    // Evaluate current position and display evaluation to user
    async evaluateCurrentPosition() {
        if (!this.analysisEngine) {
            alert('Analysis engine not initialized. Please wait or reload.');
            return;
        }
        
        const currentFEN = this.chess.fen();
        const evaluation = await this.getPositionEvaluation(currentFEN);
        
        if (!evaluation) {
            alert('Failed to evaluate position');
            return;
        }
        
        // Convert centipawns to pawn units
        const evalInPawns = (evaluation.score / 100).toFixed(2);
        const isPositive = evaluation.score > 0;
        const side = isPositive ? 'White' : 'Black';
        
        // Determine advantage level
        let advantage = 'Equal';
        const absScore = Math.abs(evaluation.score);
        if (absScore > 300) advantage = 'Winning';
        else if (absScore > 150) advantage = 'Clear advantage';
        else if (absScore > 50) advantage = 'Slight advantage';
        
        alert(`📊 Position Evaluation\n\n` +
              `Score: ${isPositive ? '+' : ''}${evalInPawns}\n` +
              `Advantage: ${advantage} for ${side}\n` +
              `Depth: 18\n\n` +
              `${absScore < 50 ? 'Position is balanced' : side + ' has the advantage'}`);
    }
    
    calculateELO() {
        if (this.ratingData.moveCount < 3) {
            return null;
        }
        if (this.ratingData.ratingUnavailable) {
            return {
                noRating: true,
                accuracy: this.ratingData.accuracy,
                totalMoves: this.ratingData.moveCount,
                analysed: this.ratingData.analysedMoves,
                best: this.ratingData.bestMoves || 0,
                good: this.ratingData.goodMoves || 0,
                inacc: this.ratingData.inaccuracies || 0,
                mistakes: this.ratingData.mistakes || 0,
                blunders: this.ratingData.blunders || 0,
                result: this.ratingData.result === 'win' ? '✅ You won!'
                    : this.ratingData.result === 'loss' ? '❌ You lost' : '🤝 Draw'
            };
        }
        
        const elo = this.ratingData.estimatedELO || this.ratingData.baseElo || 1200;
        const result = this.ratingData.result;
        
        // Level determination
        let level, levelEmoji, description;
        if (elo >= 2000) {
            level = 'Expert';
            levelEmoji = '🏆';
            description = 'Exceptional play! Deep strategic understanding.';
        } else if (elo >= 1700) {
            level = 'Advanced';
            levelEmoji = '💪';
            description = 'Strong tactical skills and positional awareness.';
        } else if (elo >= 1300) {
            level = 'Intermediate';
            levelEmoji = '🎯';
            description = 'Good fundamentals, room for growth.';
        } else if (elo >= 800) {
            level = 'Beginner';
            levelEmoji = '��';
            description = 'Learning the basics, keep practicing!';
        } else {
            level = 'Novice';
            levelEmoji = '🌱';
            description = 'Just starting out, everyone begins here!';
        }
        
        // Result message
        let resultMsg;
        if (result === 'win') resultMsg = '✅ You won!';
        else if (result === 'loss') resultMsg = '❌ You lost';
        else resultMsg = '🤝 Draw';
        
        // Build detailed stats
        let statsHTML = '';
        if (this.ratingData.brilliantMoves !== undefined && this.ratingData.brilliantMoves > 0) {
            statsHTML += `<div style="color: #FFD700; font-size: 15px; margin: 8px 0; font-weight: bold;">✨ Brilliant Moves: ${this.ratingData.brilliantMoves}</div>`;
        }
        if (this.ratingData.bestMoves !== undefined) {
            statsHTML += `<div style="color: #fff; font-size: 14px; margin: 5px 0;">⭐ Best Moves: ${this.ratingData.bestMoves}</div>`;
        }
        if (this.ratingData.goodMoves !== undefined) {
            statsHTML += `<div style="color: #fff; font-size: 14px; margin: 5px 0;">👍 Good Moves: ${this.ratingData.goodMoves}</div>`;
        }
        if (this.ratingData.inaccuracies !== undefined) {
            statsHTML += `<div style="color: #fff; font-size: 14px; margin: 5px 0;">⚡ Inaccuracies: ${this.ratingData.inaccuracies}</div>`;
        }
        if (this.ratingData.mistakes !== undefined) {
            statsHTML += `<div style="color: #fff; font-size: 14px; margin: 5px 0;">⚠️ Mistakes: ${this.ratingData.mistakes}</div>`;
        }
        if (this.ratingData.blunders !== undefined) {
            statsHTML += `<div style="color: #ff6b6b; font-size: 14px; margin: 5px 0;">❌ Blunders: ${this.ratingData.blunders}</div>`;
        }
        if (this.ratingData.totalCentipawnLoss !== undefined && this.ratingData.moveCount > 0) {
            const avgCPL = Math.round(this.ratingData.totalCentipawnLoss / this.ratingData.moveCount);
            statsHTML += `<div style="color: #aaa; font-size: 13px; margin: 10px 0 5px 0; border-top: 1px solid rgba(255,255,255,0.1); padding-top: 8px;">📊 Avg Centipawn Loss: ${avgCPL}</div>`;
        }
        
        return {
            elo: Math.round(elo),
            eloRange: this.ratingData.ratingLow && this.ratingData.ratingHigh
                ? `${this.ratingData.ratingLow}-${this.ratingData.ratingHigh}`
                : `${Math.round(elo - 100)}-${Math.round(elo + 100)}`,
            games: this.ratingData.ratingGames || 1,
            provisional: !!this.ratingData.ratingProvisional,
            level: level,
            levelEmoji: levelEmoji,
            description: description,
            totalMoves: this.ratingData.moveCount,
            result: resultMsg,
            statsHTML: statsHTML
        };
    }
    
    showRatingModal() {
        const result = this.calculateELO();
        if (!result) {
            console.error('❌ calculateELO returned null!');
            alert('Not enough moves to estimate ELO. Play at least 3 moves.');
            return;
        }
        const ratingResult = document.getElementById('ratingResult');
        if (result.noRating) {
            ratingResult.innerHTML = `
                <div style="text-align: center; margin-bottom: 20px;">
                    <div style="font-size: 48px; margin-bottom: 10px;">📊</div>
                    <div style="font-size: 20px; color: #4CAF50; font-weight: bold; margin-bottom: 8px;">
                        Game analysed — ${result.accuracy}% accuracy
                    </div>
                    <div style="font-size: 16px; color: #aaa; margin-bottom: 12px;">${result.result}</div>
                    <div style="font-size: 13px; color: #888; line-height: 1.5;">
                        ${result.totalMoves} moves played, ${result.analysed} scored against the engine.<br>
                        No rating is shown, because a single game cannot measure a rating
                        accurately enough to be trusted.
                    </div>
                </div>
                <div style="background: rgba(255,255,255,0.05); padding: 15px; border-radius: 8px;">
                    <div style="color: #fff; font-size: 14px; margin: 4px 0;">⭐ Best: ${result.best}</div>
                    <div style="color: #fff; font-size: 14px; margin: 4px 0;">👍 Good: ${result.good}</div>
                    <div style="color: #fff; font-size: 14px; margin: 4px 0;">⚡ Inaccuracies: ${result.inacc}</div>
                    <div style="color: #fff; font-size: 14px; margin: 4px 0;">⚠️ Mistakes: ${result.mistakes}</div>
                    <div style="color: #ff6b6b; font-size: 14px; margin: 4px 0;">❌ Blunders: ${result.blunders}</div>
                </div>`;
            return;
        }
        ratingResult.innerHTML = `
            <div style="text-align: center; margin-bottom: 20px;">
                <div style="font-size: 48px; margin-bottom: 10px;">${result.levelEmoji}</div>
                <div style="font-size: 24px; color: #4CAF50; font-weight: bold; margin-bottom: 5px;">${result.level}</div>
                <div style="font-size: 42px; color: #fff; font-weight: bold; margin: 15px 0; text-shadow: 0 0 20px rgba(76, 175, 80, 0.5);">ELO: ${result.elo}</div>
                <div style="font-size: 16px; color: #aaa; margin-bottom: 10px;">Estimated Range: ${result.eloRange}</div>
                <div style="font-size: 13px; color: #888; margin-bottom: 10px;">
                    ${result.provisional
                        ? `Provisional — based on ${result.games} game${result.games === 1 ? '' : 's'}. Play 3+ games to tighten this.`
                        : `Based on your last ${result.games} games`}
                </div>
                <div style="font-size: 18px; color: #fff; margin-bottom: 10px;">${result.result}</div>
            </div>
            
            <div style="background: rgba(255, 255, 255, 0.05); padding: 15px; border-radius: 8px; margin-bottom: 15px;">
                <div style="color: #aaa; font-size: 14px; margin-bottom: 10px; border-bottom: 1px solid rgba(255,255,255,0.1); padding-bottom: 8px;">📊 Game Summary</div>
                <div style="color: #fff; font-size: 15px; margin: 8px 0;">Moves played: ${result.totalMoves}</div>
                ${result.statsHTML || ''}
            </div>
            
            <div style="color: #ddd; font-size: 14px; line-height: 1.6; padding: 10px; background: rgba(76, 175, 80, 0.1); border-left: 3px solid #4CAF50; border-radius: 4px;">
                ${result.description}
            </div>
            
            <div style="color: #888; font-size: 11px; margin-top: 15px; text-align: center; font-style: italic;">
                Analysis powered by The Tester • ${result.totalMoves} moves analyzed
            </div>
        `;
        
        this.showSections(['ratingModal'], [], 'flex');
    }

    renderCoordinates() {
        const ranksLeft = document.getElementById('ranksLeft');
        const filesBottom = document.getElementById('filesBottom');
        
        if (!ranksLeft || !filesBottom) return;
        
        ranksLeft.innerHTML = '';
        filesBottom.innerHTML = '';
        
        // Determine orientation based on player color AND manual flip
        const isFlipped = this.boardFlipped ? 
            (this.playerColor === 'w') : 
            (this.playerColor === 'b');
        
        if (isFlipped) {
            // Board is flipped, show coordinates accordingly
            for (let i = 0; i < 8; i++) {
                const rank = document.createElement('div');
                rank.textContent = i + 1;
                ranksLeft.appendChild(rank);
            }
            
            const files = ['h', 'g', 'f', 'e', 'd', 'c', 'b', 'a'];
            files.forEach(file => {
                const fileEl = document.createElement('div');
                fileEl.textContent = file;
                filesBottom.appendChild(fileEl);
            });
        } else {
            // Normal orientation
            for (let i = 8; i >= 1; i--) {
                const rank = document.createElement('div');
                rank.textContent = i;
                ranksLeft.appendChild(rank);
            }
            
            const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
            files.forEach(file => {
                const fileEl = document.createElement('div');
                fileEl.textContent = file;
                filesBottom.appendChild(fileEl);
            });
        }
    }

    // Build chess.com-style move tile with piece icon + classification badge
    buildAnnotatedMoveHtml(moveSan, moveIndex) {
        if (!moveSan) return '';
        
        // Determine piece (e.g. 'wP', 'bN') from moveHistory
        let pieceKey = 'wP';
        if (this.moveHistory && this.moveHistory[moveIndex]) {
            const md = this.moveHistory[moveIndex].move;
            if (md && md.color && md.piece) {
                pieceKey = md.color + md.piece.toUpperCase();
            }
        }
        
        // Piece unicode (inline, no SVG complexity)
        let pieceHtml = '';
        if (this.pieceUnicode && this.pieceUnicode[pieceKey]) {
            pieceHtml = this.pieceUnicode[pieceKey];
        }
        
        // Classification badge
        let badgeHtml = '';
        if (this.annotations && this.annotations[moveIndex]) {
            const classification = this.annotations[moveIndex];
            const annot = this.getAnnotationSymbol(classification);
            if (annot) {
                badgeHtml = `<span class="move-tile-badge ${annot.class}" data-move-index="${moveIndex}">${annot.symbol}</span>`;
            }
        }
        
        // Active move highlight
        const isActive = this.analysisMode && this.currentMoveIndex === moveIndex;
        const activeClass = isActive ? 'move-tile-active' : '';
        
        // Classification class for background highlight
        const classClass = (this.annotations && this.annotations[moveIndex])
            ? `class-bg-${this.annotations[moveIndex]}`
            : '';
        
        return `<span class="move-tile ${activeClass} ${classClass}" data-move-index="${moveIndex}">
            <span class="move-tile-piece">${pieceHtml}</span>
            <span class="move-tile-san">${moveSan}</span>
            ${badgeHtml}
        </span>`;
    }

    updateMoveList() {
        const history = this.chess.history();
        this.movesList.innerHTML = '';

        for (let i = 0; i < history.length; i += 2) {
            const moveNumber = Math.floor(i / 2) + 1;
            const moveRow = document.createElement('div');
            moveRow.className = 'move-row';
            
            // Highlight current move in analysis mode
            if (this.analysisMode && (i === this.currentMoveIndex || i + 1 === this.currentMoveIndex)) {
                moveRow.classList.add('active-move-row');
            }

            // White move with annotation
            const whiteMoveHtml = this.buildAnnotatedMoveHtml(history[i], i);

            // Black move with annotation
            const blackMoveHtml = this.buildAnnotatedMoveHtml(history[i + 1], i + 1);

            moveRow.innerHTML = `
                <span class="move-number">${moveNumber}.</span>
                <span class="move-cell move-cell-white" data-move-index="${i}">${whiteMoveHtml}</span>
                <span class="move-cell move-cell-black" data-move-index="${i + 1}">${blackMoveHtml}</span>
            `;

            this.movesList.appendChild(moveRow);
        }

        this.movesList.scrollTop = this.movesList.scrollHeight;
    }

    // Offer The Tester at most monthly, and only to players who have already
    // played and seen a reminder before — never on a first visit, never mid-game.
    checkTesterReminder() {
        if (this.gameStarted) return;
        if (safeStorage.getInt('gamesPlayed', 0) < 1) return;
        if (!this.lastTesterReminder) return;

        const last = new Date(this.lastTesterReminder);
        if (isNaN(last.getTime())) return;

        const thirtyDays = 30 * 24 * 60 * 60 * 1000;
        if (Date.now() - last.getTime() > thirtyDays) {
            this.showTesterReminderPopup();
        }
    }
    
    // Show Tester reminder popup
    showTesterReminderPopup() {
        const popup = document.createElement('div');
        popup.id = 'testerReminderPopup';
        popup.className = 'tester-reminder-overlay';
        
        const userELO = this.userCurrentELO;
        const hasEstimate = safeStorage.get('testerEstimatedELO', null) !== null;
        const lastReminder = new Date(this.lastTesterReminder);
        const months = isNaN(lastReminder.getTime()) ? 0
            : Math.max(1, Math.round((Date.now() - lastReminder.getTime()) / (30 * 24 * 60 * 60 * 1000)));
        const sinceText = months > 0
            ? `It's been ${months} month${months === 1 ? '' : 's'} since your last rating check.`
            : 'Time for a fresh rating check.';
        
        // Get display name from localStorage or fallback
        const username = safeStorage.get('displayName') ||
            ((typeof currentUser !== 'undefined' && currentUser && currentUser.email) 
                ? currentUser.email.split('@')[0] 
                : 'Player');
        
        popup.innerHTML = `
            <div class="tester-reminder-content">
                <h2 style="color: #e94560; margin-bottom: 20px; font-size: 28px;">🧪 The Tester Wants to Challenge You, ${username}!</h2>
                <p style="color: #fff; font-size: 16px; margin-bottom: 15px;">${sinceText}</p>
                <div style="background: rgba(255,255,255,0.1); padding: 20px; border-radius: 10px; margin: 20px 0;">
                    <p style="color: #4CAF50; font-size: 18px; margin: 10px 0;">Measured from your moves, not from the result</p>
                    <p style="color: #2196F3; font-size: 18px; margin: 10px 0;">${hasEstimate ? username + "'s last estimate: <strong>~" + userELO + '</strong>' : 'No rating measured yet'}</p>
                    <p style="color: #FFD700; font-size: 20px; margin: 15px 0; font-weight: bold;">${hasEstimate ? 'Your games are averaged into a confidence band' : 'Your first test takes one game'}</p>
                </div>
                <p style="color: #aaa; font-size: 14px; margin-bottom: 25px;">Play The Tester for an updated estimate.</p>
                <div style="display: flex; gap: 15px; justify-content: center;">
                    <button id="acceptTesterBtn" style="padding: 15px 30px; background: linear-gradient(135deg, #e94560, #c23152); border: none; border-radius: 8px; color: #fff; font-size: 16px; font-weight: 600; cursor: pointer;">Accept Challenge</button>
                    <button id="dismissTesterBtn" style="padding: 15px 30px; background: rgba(255,255,255,0.1); border: 1px solid rgba(255,255,255,0.3); border-radius: 8px; color: #fff; font-size: 16px; cursor: pointer;">Maybe Later</button>
                </div>
            </div>
        `;
        
        document.body.appendChild(popup);
        
        // Add event listeners
        document.getElementById('acceptTesterBtn').addEventListener('click', () => this.acceptTesterChallenge());
        document.getElementById('dismissTesterBtn').addEventListener('click', () => this.dismissTesterReminder());
    }
    
    // Accept Tester challenge
    acceptTesterChallenge() {
        const popup = document.getElementById('testerReminderPopup');
        if (popup) popup.remove();
        
        // Update last reminder date
        this.lastTesterReminder = new Date().toISOString();
        safeStorage.set('lastTesterReminder', this.lastTesterReminder);
        
        // Start a game against The Tester
        this.selectedBot = 'tester';
        this.playerColor = 'w';
        this.timerMode = 'infinite';
        this.updateBotDisplay();
        this.ensureAudioContext();
        this.startGame();
    }
    
    // Dismiss Tester reminder
    dismissTesterReminder() {
        const popup = document.getElementById('testerReminderPopup');
        if (popup) popup.remove();
        
        this.lastTesterReminder = new Date().toISOString();
        safeStorage.set('lastTesterReminder', this.lastTesterReminder);
    }
    
    // Calculate ELO boost after playing The Tester
    /** Record a measured estimate as the player's rating — in both directions,
     *  with no "boost". Move quality is the measurement; vanity inflation is not. */
    applyMeasuredRating(measuredELO) {
        if (!measuredELO || measuredELO < 200) return;
        this.userCurrentELO = Math.round(measuredELO);
        safeStorage.set('userELO', this.userCurrentELO);
        safeStorage.set('testerEstimatedELO', this.userCurrentELO);

        const sidebarELO = document.getElementById('sidebarELO');
        if (sidebarELO) sidebarELO.textContent = `Rating: ${this.userCurrentELO}`;
        const ratingEl = document.querySelector('.player-info.bottom .rating');
        if (ratingEl) ratingEl.textContent = 'ELO: ' + this.userCurrentELO;
    }

    updateStatus() {
        if (this.chess.game_over()) {
            this.gameOver = true;
            // Call handleGameOver() which will run async analysis for The Tester
            this.handleGameOver();
            return;
        }

        // Detect opening
        this.openingName = this.detectOpening();
        
        let turn;
        if (this.isOnlineGame) {
            const opponentName = this.onlineOpponent?.displayName || 'Opponent';
            turn = this.chess.turn() === this.playerColor ? 'Your' : opponentName + "'s";
        } else {
            const botName = this.getBotDisplayName() + "'s";
            turn = this.chess.turn() === this.playerColor ? 'Your' : (this.gameMode === 'practice' ? "Engine's" : botName);
        }
        const inCheck = this.chess.in_check() ? ' - CHECK!' : '';
        
        this.statusDisplay.textContent = `${turn} turn${inCheck}`;
        
        // Update opening display
        const openingDisplay = document.getElementById('openingDisplay');
        if (openingDisplay && this.openingName) {
            openingDisplay.textContent = '📖 ' + this.openingName;
        } else if (openingDisplay) {
            openingDisplay.textContent = '';
        }
        
        // Update win probability after each move
        this.updateWinProbability();
        
        // Update turn indicator
        this.updateTurnIndicator();
        
        // Update nav buttons (chess.com style)
        this.updateNavButtons();
    }

    async handleGameOver() {
        this._botThinking = false;
        // ── Guard: ensure playerColor is valid before determining result ──
        if (!this.playerColor || (this.playerColor !== 'w' && this.playerColor !== 'b')) {
            console.warn('[GameOver] ⚠️ Invalid playerColor:', this.playerColor, '— defaulting to w');
            this.playerColor = 'w';
        }
        
        console.log('[GameOver] State:', {
            playerColor: this.playerColor,
            turn: this.chess.turn(),
            inCheckmate: this.chess.in_checkmate(),
            inDraw: this.chess.in_draw(),
            inStalemate: this.chess.in_stalemate(),
            selectedBot: this.selectedBot,
            gameMode: this.gameMode,
            moveCount: this.moveHistory.length
        });
        
        // If online game, write result to Firebase
        if (this.isOnlineGame && this.onlineGameRef) {
            let winner, method;
            if (this.chess.in_checkmate()) {
                winner = this.chess.turn() === 'w' ? 'black' : 'white';
                method = 'checkmate';
            } else if (this.chess.in_draw() || this.chess.in_stalemate()) {
                winner = 'draw';
                method = this.chess.in_stalemate() ? 'stalemate' : 'agreement';
            }
            if (winner) {
                await this.onlineGameRef.child('game').update({
                    result: { winner, method },
                    status: 'finished'
                });
                await this.onlineGameRef.update({ status: 'finished' });
            }
        }
        
        // Stop the timer when game ends
        this.stopTimer();
        
        // Clear turn indicator
        this.updateTurnIndicator();
        
        let title, message;
        let botDisplayName;
        
        // Set bot display name based on game mode
        if (this.gameMode === 'practice') {
            botDisplayName = 'The engine';
        } else {
            botDisplayName = this.getBotDisplayName();
        }

        if (this.chess.in_checkmate()) {
            // Chess.com-style checkmate visual + sound effect
            this.playCheckmateSound();
            this.showCheckmateEffect();
            
            const matePattern = this.detectCheckmatePattern();
            
            if (this.chess.turn() !== this.playerColor) {
                title = '🎉 Victory!';
                message = `You checkmated ${botDisplayName}! Incredible game!`;
                if (matePattern) {
                    message += `\n\nCheckmate Pattern: ${matePattern}`;
                }
                // Immediate confetti burst — always visible regardless of modal
                if (typeof confetti !== 'undefined') {
                    confetti({
                        particleCount: 120,
                        spread: 80,
                        origin: { y: 0.6 }
                    });
                }
                this.triggerConfetti();
            } else {
                title = 'Defeat';
                message = `${botDisplayName} checkmated you.`;
                if (matePattern) {
                    message += `\n\nCheckmate Pattern: ${matePattern}`;
                } else {
                    message += ' Better luck next time!';
                }
            }
        } else if (this.chess.in_stalemate()) {
            title = 'Stalemate';
            message = 'The game ended in a stalemate.';
        } else if (this.chess.in_draw()) {
            // Other draws: insufficient material, threefold repetition, 50-move rule
            title = 'Draw';
            message = 'The game ended in a draw.';
        }

        const modal = document.getElementById('gameOverModal');
        document.getElementById('gameOverTitle').textContent = title;
        document.getElementById('gameOverMessage').textContent = message;
        modal.style.display = 'flex';
        
        // Hide bot chat on game end
        const botChatSection = document.getElementById('botChatSection');
        if (botChatSection) botChatSection.style.display = 'none';

        // Save game to history for profile page
        const gameResult = title === '🎉 Victory!' ? 'win' : title === 'Defeat' ? 'loss' : 'draw';
        this.saveGameToHistory(gameResult, message, botDisplayName);

        // Show rating modal for The Tester
        if (this.selectedBot === 'tester') {
            try {
                await this.analyzeAllMoves();
                if (this.ratingData.analysisFailed === 'bridge') {
                    alert('The Tester needs the analysis engine running.\n\nRun start-engines.sh in the Chess folder, then reload the page.');
                    return;
                }
                // Check if we have enough data
                if (this.ratingData.ratingUnavailable) {
                    setTimeout(() => this.showRatingModal(), 1000);
                    return;
                }
                if (!this.ratingData.estimatedELO) {
                    console.error('❌ No ELO estimated!');
                    alert('Unable to calculate ELO. Please play more moves.');
                    return;
                }
                
                // Show rating modal after a delay (after game over modal is visible)
                setTimeout(() => {
                    this.showRatingModal();
                    
                    // Apply the measured rating after the modal is up
                    const estimatedELO = this.ratingData.estimatedELO || 1200;
                    setTimeout(() => {
                        this.applyMeasuredRating(estimatedELO);
                    }, 2000);
                }, 1000);
            } catch (error) {
                console.error('❌ Error during ELO analysis:', error);
                console.error('Error stack:', error.stack);
                // Show error message
                alert('Error calculating ELO: ' + error.message);
            }
        }

        // Auto-analyze when game ends
        if (this.moveHistory.length > 0) {
            await this.analyzeGame();
        }
    }

    triggerConfetti() {
        const duration = 3000;
        const end = Date.now() + duration;

        (function frame() {
            confetti({
                particleCount: 5,
                angle: 60,
                spread: 55,
                origin: { x: 0 },
                colors: ['#4CAF50', '#FFD700', '#2196F3', '#9C27B0']
            });
            
            confetti({
                particleCount: 5,
                angle: 120,
                spread: 55,
                origin: { x: 1 },
                colors: ['#4CAF50', '#FFD700', '#2196F3', '#9C27B0']
            });

            if (Date.now() < end) {
                requestAnimationFrame(frame);
            }
        }());
    }

    /**
     * Play checkmate sound using the existing Audio system.
     * Uses checkmate.mp3 if available, falls back to check.mp3.
     */
    playCheckmateSound() {
        try {
            const sound = this.sounds.checkmate;
            // If checkmate.mp3 failed to load, fall back to check.mp3
            if (sound && sound.readyState >= 2) {
                sound.currentTime = 0;
                sound.play().catch(() => {});
            } else {
                // Fallback: clone check.mp3 so it plays even if check.mp3 is already playing
                const fallback = this.sounds.check.cloneNode();
                fallback.volume = 0.9;
                fallback.play().catch(() => {});
            }
        } catch (e) {
            // Silent fail
        }
    }

    /**
     * Show chess.com-style checkmate visual effect:
     * - Red pulsing overlay + "Checkmate" badge on the losing king's square
     * - Green pulsing overlay + "Winner" badge on the winning king's square
     */
    showCheckmateEffect() {
        const board = this.chess.board();
        let checkmatedSquare = null;  // King that is checkmated (its side to move)
        let winningSquare = null;    // King that delivered checkmate
        
        // The side whose turn it is (in checkmate) is the LOSING side
        const losingColor = this.chess.turn();
        const winningColor = losingColor === 'w' ? 'b' : 'w';
        
        for (let row = 0; row < 8; row++) {
            for (let col = 0; col < 8; col++) {
                const piece = board[row][col];
                if (piece && piece.type === 'k') {
                    const sq = String.fromCharCode(97 + col) + (8 - row);
                    if (piece.color === losingColor) {
                        checkmatedSquare = sq;
                    } else if (piece.color === winningColor) {
                        winningSquare = sq;
                    }
                }
            }
        }
        
        // Overlay on checkmated king
        if (checkmatedSquare) {
            const sqEl = this.board.querySelector('[data-square="' + checkmatedSquare + '"]');
            if (sqEl) {
                const overlay = document.createElement('div');
                overlay.className = 'checkmate-overlay';
                overlay.innerHTML = '<div class="checkmate-bg"></div><div class="checkmate-badge"><span class="checkmate-icon">\u265A</span><span class="checkmate-text">Checkmate</span></div>';
                sqEl.appendChild(overlay);
            }
        }
        
        // Overlay on winning king
        if (winningSquare) {
            const sqEl = this.board.querySelector('[data-square="' + winningSquare + '"]');
            if (sqEl) {
                const overlay = document.createElement('div');
                overlay.className = 'winner-overlay';
                overlay.innerHTML = '<div class="winner-bg"></div><div class="winner-badge"><span class="checkmate-text">Winner</span><span class="checkmate-icon">\u2654</span></div>';
                sqEl.appendChild(overlay);
            }
        }
    }

    // Shared game restart logic — used by both New Game and Play Again buttons
    restartWithSettings({ practiceMode, engineElo, bot, timerMode, playerColor }) {
        this.resetGame();
        
        // Restore game mode settings
        if (practiceMode) {
            this.gameMode = 'practice';
            this.engineElo = engineElo;
            this.selectedBot = null; // Practice mode doesn't use selectedBot
            
            // Reconfigure Stockfish for practice mode
            if (this.stockfish && engineElo) {
                const skillLevel = this.getSkillLevel(engineElo);
                this.stockfish.postMessage(`setoption name Skill Level value ${skillLevel}`);
            }
        } else if (bot) {
            this.selectedBot = bot;
        }
        
        if (timerMode) this.timerMode = timerMode;
        if (playerColor) this.playerColor = playerColor;
        
        // Update UI dropdowns to match restored settings
        const timeSelect = document.getElementById('sidebarTimeSelect');
        const colorSelect = document.getElementById('sidebarColorSelect');
        if (timeSelect && timerMode) timeSelect.value = timerMode;
        if (colorSelect && playerColor) colorSelect.value = playerColor;
        
        this.updateBotDisplay();
        
        // Hide chess.com sidebar if visible
        const chessSidebar = document.getElementById('chessSidebar');
        if (chessSidebar) {
            chessSidebar.classList.remove('sidebar-visible');
            chessSidebar.style.display = 'none';
        }
        const chessBackdrop = document.getElementById('chessSidebarBackdrop');
        if (chessBackdrop) chessBackdrop.classList.remove('active');
        
        // Only reposition sidebar menu on desktop (mobile uses overlay)
        if (window.innerWidth > 768) {
            const sidebarMenu = document.getElementById('sidebarMenu');
            if (sidebarMenu) sidebarMenu.style.left = '0';
        }
        
        this.ensureAudioContext(); // prime AudioContext during user gesture
        this.startGame();
    }

    setupEventListeners() {
        // Make chessGame available globally for other functions
        window.chessGame = this;
        
        document.getElementById('newGame').addEventListener('click', () => {
            if (this.isOnlineGame) {
                this.leaveOnlineGame();
                this.resetGame();
                return;
            }
            const wasPracticeMode = this.gameMode === 'practice';
            const savedEngineElo = this.engineElo;
            const savedTimerMode = this.timerMode;
            const savedBot = this.selectedBot;
            const savedPlayerColor = this.playerColor;
            
            if (wasPracticeMode || savedBot) {
                this.restartWithSettings({
                    practiceMode: wasPracticeMode,
                    engineElo: savedEngineElo,
                    bot: savedBot,
                    timerMode: savedTimerMode,
                    playerColor: savedPlayerColor
                });
            } else {
                this.resetGame();
            }
        });
        const playAgainBtn = document.getElementById('playAgain');
        if (playAgainBtn) {
            playAgainBtn.addEventListener('click', () => {
                this.showSections([], ['gameOverModal']);
                
                const wasPracticeMode = this.gameMode === 'practice';
                const savedEngineElo = this.engineElo;
                const savedBot = this.selectedBot;
                const savedTimerMode = this.timerMode;
                const savedPlayerColor = this.playerColor;
                
                this.restartWithSettings({
                    practiceMode: wasPracticeMode,
                    engineElo: savedEngineElo,
                    bot: wasPracticeMode ? null : savedBot,
                    timerMode: savedTimerMode,
                    playerColor: savedPlayerColor
                });
            });
        } else {
            console.error('❌ playAgain button not found in DOM');
        }
        
        // Close game over modal
        const closeGameOverBtn = document.getElementById('closeGameOver');
        if (closeGameOverBtn) {
            closeGameOverBtn.addEventListener('click', () => {
                this.showSections([], ['gameOverModal']);
            });
        }
        document.getElementById('reviewGame').addEventListener('click', () => {
            this.showSections([], ['gameOverModal']);
            // Use Promise to handle async safely — guard inside analyzeGame prevents race
            this.analyzeGame();
        });
        document.getElementById('analyzeBtn').addEventListener('click', () => this.analyzeGame());
        document.getElementById('closeImportModal').addEventListener('click', () => {
            document.getElementById('importModal').style.display = 'none';
        });
        // Close modal on overlay click
        document.getElementById('importModal').addEventListener('click', (e) => {
            if (e.target === document.getElementById('importModal')) {
                document.getElementById('importModal').style.display = 'none';
            }
        });

        // Import tab switching
        document.querySelectorAll('.import-tab').forEach((tab) => {
            tab.addEventListener('click', () => {
                document.querySelectorAll('.import-tab').forEach((t) => t.classList.remove('import-tab-active'));
                tab.classList.add('import-tab-active');
                document.querySelectorAll('.import-panel').forEach((p) => p.style.display = 'none');
                const panel = document.querySelector('.import-panel[data-import-panel="' + tab.dataset.importTab + '"]');
                if (panel) panel.style.display = 'block';
            });
        });

        // PGN Load button
        document.getElementById('loadPgnBtn').addEventListener('click', () => {
            const pgn = document.getElementById('pgnInput').value;
            this.importPGN(pgn);
        });

        // Chess.com Search button
        document.getElementById('searchChesscomBtn').addEventListener('click', () => {
            const username = document.getElementById('chesscomUsername').value.trim();
            if (username) {
                this.loadChesscomGamesList(username);
            } else {
                alert('Please enter a Chess.com username.');
            }
        });

        // Chess.com username enter key support
        document.getElementById('chesscomUsername').addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                document.getElementById('searchChesscomBtn').click();
            }
        });

        // URL Load button
        document.getElementById('loadUrlBtn').addEventListener('click', async () => {
            const url = document.getElementById('chesscomUrlInput').value;
            if (url) {
                await this.importChesscomURL(url);
            } else {
                alert('Please enter a Chess.com game URL.');
            }
        });

        // Analyze imported game button
        document.getElementById('analyzeImportedBtn').addEventListener('click', async () => {
            // If a chess.com game was selected, import it first (auto-analyzes after import)
            if (this._chesscomGames && this._selectedChesscomGameIdx !== undefined) {
                await this.importSelectedChesscomGame();
                document.getElementById('importModal').style.display = 'none';
                // Analysis already triggered by importChesscomGame
                return;
            }
            // For PGN paste imports, close modal and analyze
            document.getElementById('importModal').style.display = 'none';
            this.analyzeGame();
        });

        document.getElementById('undoBtn').addEventListener('click', () => this.undoMove());
        document.getElementById('flipBoardBtn').addEventListener('click', () => this.flipBoard());
        document.getElementById('resignBtn').addEventListener('click', () => {
            if (confirm('Are you sure you want to resign?')) {
                if (this.isOnlineGame) {
                    this.resignOnlineGame();
                } else {
                    this.resignGame();
                }
            }
        });
        
        // Draw button (visible only during online games)
        const drawBtn = document.getElementById('drawBtn');
        if (drawBtn) {
            drawBtn.addEventListener('click', () => {
                if (this.isOnlineGame) {
                    this.offerDraw();
                    drawBtn.style.opacity = '0.5';
                    drawBtn.disabled = true;
                    setTimeout(() => {
                        drawBtn.style.opacity = '1';
                        drawBtn.disabled = false;
                    }, 5000);
                }
            });
        }
        
        // Keyboard shortcuts
        document.addEventListener('keydown', (e) => {
            // Don't trigger shortcuts when typing in inputs
            if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
            
            switch (e.key.toLowerCase()) {
                case 'u':
                    e.preventDefault();
                    this.undoMove();
                    break;
                case 'f':
                    e.preventDefault();
                    this.flipBoard();
                    break;
                case 'r':
                    e.preventDefault();
                    if (this.gameStarted && !this.gameOver && confirm('Are you sure you want to resign?')) {
                        this.resignGame();
                    }
                    break;
                case 'n':
                    e.preventDefault();
                    if (!this.gameOver && this.gameStarted && !confirm('Start a new game? Current progress will be lost.')) break;
                    document.getElementById('newGame').click();
                    break;
            }
        });
        
        // Rating modal close button
        document.getElementById('closeRatingModal').addEventListener('click', () => {
            document.getElementById('ratingModal').style.display = 'none';
        });
        
        // Sidebar menu functions
        window.togglePlayMenu = () => {
            const submenu = document.getElementById('playSubmenu');
            const arrow = document.getElementById('playArrow');
            const playMenu = document.getElementById('menuPlay');
            
            if (submenu.style.display === 'none' || submenu.style.display === '') {
                submenu.style.display = 'block';
                arrow.style.transform = 'rotate(90deg)';
                playMenu.style.background = 'rgba(255, 255, 255, 0.12)';
            } else {
                submenu.style.display = 'none';
                arrow.style.transform = 'rotate(0deg)';
                playMenu.style.background = 'rgba(255, 255, 255, 0.08)';
            }
        };
        
        // Hover open/close for Play submenu (desktop)
        let _playSubmenuCloseTimer = null;
        window.openPlaySubmenu = () => {
            if (_playSubmenuCloseTimer) { clearTimeout(_playSubmenuCloseTimer); _playSubmenuCloseTimer = null; }
            const submenu = document.getElementById('playSubmenu');
            const arrow = document.getElementById('playArrow');
            const playMenu = document.getElementById('menuPlay');
            if (submenu.style.display === 'none' || submenu.style.display === '') {
                submenu.style.display = 'block';
                arrow.style.transform = 'rotate(90deg)';
                playMenu.style.background = 'rgba(255, 255, 255, 0.12)';
            }
        };
        window.schedulePlaySubmenuClose = () => {
            _playSubmenuCloseTimer = setTimeout(() => {
                const submenu = document.getElementById('playSubmenu');
                const arrow = document.getElementById('playArrow');
                const playMenu = document.getElementById('menuPlay');
                submenu.style.display = 'none';
                arrow.style.transform = 'rotate(0deg)';
                playMenu.style.background = 'rgba(255, 255, 255, 0.08)';
            }, 300);
        };
        
        // Tutorial functions
        window.showTutorialStep = (step) => {
            // Hide all steps
            document.querySelectorAll('.tutorial-step').forEach(el => {
                el.style.display = 'none';
            });
            
            // Show selected step
            const selectedStep = document.querySelector(`.tutorial-step[data-step="${step}"]`);
            if (selectedStep) {
                selectedStep.style.display = 'block';
            }
            
            // Update navigation buttons
            document.querySelectorAll('.tutorial-nav-btn').forEach(btn => {
                const btnStep = parseInt(btn.dataset.step);
                if (btnStep === step) {
                    btn.style.background = '#769656';
                    btn.style.border = 'none';
                    btn.style.fontWeight = '600';
                } else {
                    btn.style.background = 'rgba(255, 255, 255, 0.1)';
                    btn.style.border = '1px solid rgba(255, 255, 255, 0.2)';
                    btn.style.fontWeight = '400';
                }
            });
        };
        
        window.closeTutorial = () => {
            document.getElementById('chessTutorialModal').style.display = 'none';
            // Mark tutorial as completed in localStorage
            safeStorage.set('chessTutorialCompleted', 'true');
        };
        
        window.showTutorial = () => {
            document.getElementById('chessTutorialModal').style.display = 'flex';
            // Reset to step 1
            showTutorialStep(1);
        };
        
        // Close tutorial button
        document.getElementById('closeTutorialBtn').addEventListener('click', closeTutorial);
        
        // Navigation button clicks
        document.querySelectorAll('.tutorial-nav-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const step = parseInt(btn.dataset.step);
                showTutorialStep(step);
            });
        });
        
        // Show piece movement example on mini board
        window.showPieceExample = (pieceType) => {
            const boardContainer = document.getElementById('boardExample1');
            const board = document.getElementById('pieceBoard');
            const explanation = document.getElementById('pieceExplanation');
            
            if (!boardContainer || !board || !explanation) return;
            
            // Show the board container
            boardContainer.style.display = 'block';
            
            // Clear the board
            board.innerHTML = '';
            
            // Create 8x8 board
            const squares = [];
            for (let row = 0; row < 8; row++) {
                for (let col = 0; col < 8; col++) {
                    const square = document.createElement('div');
                    const isLight = (row + col) % 2 === 0;
                    square.style.width = '40px';
                    square.style.height = '40px';
                    square.style.backgroundColor = isLight ? '#f0d9b5' : '#b58863';
                    square.style.display = 'flex';
                    square.style.alignItems = 'center';
                    square.style.justifyContent = 'center';
                    square.style.fontSize = '28px';
                    square.style.position = 'relative';
                    squares.push({ element: square, row, col });
                    board.appendChild(square);
                }
            }
            
            // Helper to render SVG piece into a square (chess.com style)
            const placePiece = (sq, pieceKey) => {
                const svgCode = window.chessGame && window.chessGame.pieceSVG ? window.chessGame.pieceSVG[pieceKey] : null;
                const ss = window.safeStorage;
                const style = ss ? ss.get('pieceStyle', 'cburnett') : 'cburnett';
                if (svgCode) {
                    let displaySvg = svgCode;
                    let cssClass = 'piece';
                        
                    if (style === 'neo') {
                        cssClass = 'piece piece-neo';
                        displaySvg = displaySvg.replace(/stroke-width="1\.5"/g, 'stroke-width="0.9"');
                        displaySvg = displaySvg.replace(/stroke-width="1\.2"/g, 'stroke-width="0.65"');
                        displaySvg = displaySvg.replace(/stroke-width="1\.3"/g, 'stroke-width="0.75"');
                        if (pieceKey.startsWith('w')) {
                            displaySvg = displaySvg.replace(/fill="#fff"/g, 'fill="#faf0dc"');
                            displaySvg = displaySvg.replace(/stroke="#000"/g, 'stroke="#8b7355"');
                        } else {
                            displaySvg = displaySvg.replace(/fill="#000"/g, 'fill="#1a1a1e"');
                            displaySvg = displaySvg.replace(/stroke="#000"/g, 'stroke="#666"');
                            displaySvg = displaySvg.replace(/stroke="#ececec"/g, 'stroke="#999"');
                        }
                    } else if (style === 'shadow') {
                        cssClass = 'piece piece-shadow';
                        if (pieceKey.startsWith('w')) {
                            displaySvg = displaySvg.replace(/fill="#fff"/g, 'fill="#faf0dc"');
                            displaySvg = displaySvg.replace(/stroke="#000"/g, 'stroke="#5c4a30"');
                        } else {
                            displaySvg = displaySvg.replace(/fill="#000"/g, 'fill="#080808"');
                            displaySvg = displaySvg.replace(/stroke="#000"/g, 'stroke="#333"');
                            displaySvg = displaySvg.replace(/stroke="#ececec"/g, 'stroke="#666"');
                        }
                    } else if (style === 'dark') {
                        cssClass = 'piece piece-dark';
                        if (pieceKey.startsWith('w')) {
                            displaySvg = displaySvg.replace(/fill="#fff"/g, 'fill="#eae4dc"');
                            displaySvg = displaySvg.replace(/stroke="#000"/g, 'stroke="#6b1010"');
                        } else {
                            displaySvg = displaySvg.replace(/fill="#000"/g, 'fill="#030303"');
                            displaySvg = displaySvg.replace(/stroke="#000"/g, 'stroke="#8b0000"');
                            displaySvg = displaySvg.replace(/stroke="#ececec"/g, 'stroke="#dd2222"');
                        }
                    } else if (style === 'cburnett') {
                        cssClass = 'piece piece-classic';
                    }
                        
                    sq.element.innerHTML = `<div class="${cssClass}" style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;">${displaySvg}</div>`;
                } else {
                    const fallbackPieces = {
                        'wK': '♔', 'wQ': '♕', 'wR': '♖', 'wB': '♗', 'wN': '♘', 'wP': '♙',
                        'bK': '♚', 'bQ': '♛', 'bR': '♜', 'bB': '♝', 'bN': '♞', 'bP': '♟'
                    };
                    sq.element.textContent = fallbackPieces[pieceKey] || pieceKey;
                    sq.element.style.fontSize = '28px';
                }
            };
            
            // Helper to place a move marker dot on a square
            const placeMarker = (sq, bgColor) => {
                const m = document.createElement('div');
                m.style.cssText = `width:12px;height:12px;border-radius:50%;position:absolute;background:${bgColor};`;
                sq.element.appendChild(m);
            };
            
            // Position piece and show movement based on type
            let explanationText;
            
            switch(pieceType) {
                case 'king':
                    // Place king on e4 (row 4, col 4 in 0-indexed from top)
                    const kingRow = 4, kingCol = 4;
                    placePiece(squares.find(s => s.row === kingRow && s.col === kingCol), 'wK');
                    // Show valid moves (1 square in any direction)
                    const kingMoves = [
                        [3, 3], [3, 4], [3, 5],
                        [4, 3],          [4, 5],
                        [5, 3], [5, 4], [5, 5]
                    ];
                    kingMoves.forEach(([r, c]) => {
                        if (r >= 0 && r < 8 && c >= 0 && c < 8) {
                            placeMarker(squares.find(s => s.row === r && s.col === c), 'rgba(118,150,86,0.6)');
                        }
                    });
                    explanationText = '♔ <strong>King</strong> on e4 can move to any adjacent square (green dots). It moves 1 square in any direction - horizontally, vertically, or diagonally.';
                    break;
                    
                case 'queen':
                    const queenRow = 3, queenCol = 3;
                    placePiece(squares.find(s => s.row === queenRow && s.col === queenCol), 'wQ');
                    // Show queen moves (all directions)
                    for (let i = 0; i < 8; i++) {
                        // Horizontal
                        if (i !== queenCol) placeMarker(squares.find(s => s.row === queenRow && s.col === i), 'rgba(118,150,86,0.6)');
                        // Vertical
                        if (i !== queenRow) placeMarker(squares.find(s => s.row === i && s.col === queenCol), 'rgba(118,150,86,0.6)');
                        // Diagonals
                        if (queenRow + (i - queenRow) >= 0 && queenRow + (i - queenRow) < 8 && i >= 0 && i < 8 && i !== queenCol) {
                            placeMarker(squares.find(s => s.row === queenRow + (i - queenRow) && s.col === i), 'rgba(118,150,86,0.6)');
                        }
                        if (queenRow - (i - queenRow) >= 0 && queenRow - (i - queenRow) < 8 && i >= 0 && i < 8 && i !== queenCol) {
                            placeMarker(squares.find(s => s.row === queenRow - (i - queenRow) && s.col === i), 'rgba(118,150,86,0.6)');
                        }
                    }
                    explanationText = '♕ <strong>Queen</strong> on d5 can move any number of squares in any direction - horizontal, vertical, or diagonal. The most powerful piece!';
                    break;
                    
                case 'rook':
                    const rookRow = 3, rookCol = 3;
                    placePiece(squares.find(s => s.row === rookRow && s.col === rookCol), 'wR');
                    // Show rook moves (horizontal and vertical)
                    for (let i = 0; i < 8; i++) {
                        if (i !== rookCol) placeMarker(squares.find(s => s.row === rookRow && s.col === i), 'rgba(118,150,86,0.6)');
                        if (i !== rookRow) placeMarker(squares.find(s => s.row === i && s.col === rookCol), 'rgba(118,150,86,0.6)');
                    }
                    explanationText = '♖ <strong>Rook</strong> on d5 can move any number of squares horizontally or vertically (green dots). Very powerful in open positions!';
                    break;
                    
                case 'bishop':
                    const bishopRow = 3, bishopCol = 3;
                    placePiece(squares.find(s => s.row === bishopRow && s.col === bishopCol), 'wB');
                    // Show bishop moves (diagonals only)
                    for (let i = -7; i <= 7; i++) {
                        if (i === 0) continue;
                        // Diagonal 1: row+i, col+i
                        const r1 = bishopRow + i, c1 = bishopCol + i;
                        if (r1 >= 0 && r1 < 8 && c1 >= 0 && c1 < 8) {
                            placeMarker(squares.find(s => s.row === r1 && s.col === c1), 'rgba(118,150,86,0.6)');
                        }
                        // Diagonal 2: row+i, col-i
                        const r2 = bishopRow + i, c2 = bishopCol - i;
                        if (r2 >= 0 && r2 < 8 && c2 >= 0 && c2 < 8) {
                            placeMarker(squares.find(s => s.row === r2 && s.col === c2), 'rgba(118,150,86,0.6)');
                        }
                    }
                    explanationText = '♗ <strong>Bishop</strong> on d5 can move any number of squares diagonally (green dots). Each bishop stays on its color (light or dark squares).';
                    break;
                    
                case 'knight':
                    const knightRow = 3, knightCol = 3;
                    placePiece(squares.find(s => s.row === knightRow && s.col === knightCol), 'wN');
                    // Show knight moves (L-shape)
                    const knightMoves = [
                        [1, 2], [1, -2], [-1, 2], [-1, -2],
                        [2, 1], [2, -1], [-2, 1], [-2, -1]
                    ];
                    knightMoves.forEach(([dr, dc]) => {
                        const r = knightRow + dr, c = knightCol + dc;
                        if (r >= 0 && r < 8 && c >= 0 && c < 8) {
                            placeMarker(squares.find(s => s.row === r && s.col === c), 'rgba(118,150,86,0.6)');
                        }
                    });
                    explanationText = '♘ <strong>Knight</strong> on d5 moves in an "L" shape: 2 squares in one direction, then 1 square perpendicular (green dots). The ONLY piece that can jump over others!';
                    break;
                    
                case 'pawn':
                    const pawnRow = 6, pawnCol = 4; // e2
                    placePiece(squares.find(s => s.row === pawnRow && s.col === pawnCol), 'wP');
                    // Show pawn moves (forward 1 or 2 squares)
                    placeMarker(squares.find(s => s.row === 5 && s.col === 4), 'rgba(118,150,86,0.6)');
                    placeMarker(squares.find(s => s.row === 4 && s.col === 4), 'rgba(118,150,86,0.6)');
                    // Show capture moves (diagonal)
                    if (pawnCol - 1 >= 0) {
                        placeMarker(squares.find(s => s.row === 5 && s.col === 3), 'rgba(244,67,54,0.6)');
                    }
                    if (pawnCol + 1 < 8) {
                        placeMarker(squares.find(s => s.row === 5 && s.col === 5), 'rgba(244,67,54,0.6)');
                    }
                    explanationText = '♙ <strong>Pawn</strong> on e2: <span style="color:#769656;">● Green dots</span> = move forward (1 or 2 squares on first move). <span style="color:#f44336;">● Red dots</span> = capture diagonally. Pawns move forward but capture diagonally!';
                    break;
            }
            
            explanation.innerHTML = explanationText;
            
            // Scroll to board
            boardContainer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        };
        
        window.showHomeSection = () => {
            const homeSection = document.getElementById('homeSection');
            if (homeSection) homeSection.style.display = 'block';
            // Hide game content
            const container = document.querySelector('.container');
            if (container) container.style.display = 'none';
            // Hide overlays
            document.getElementById('playSection').style.display = 'none';
            document.getElementById('practiceSection').style.display = 'none';
            document.getElementById('learnSection').style.display = 'none';
            const chessSidebarHome = document.getElementById('chessSidebar');
            if (chessSidebarHome) {
                chessSidebarHome.classList.remove('sidebar-visible');
                chessSidebarHome.style.display = 'none';
            }
            const homeBackdrop = document.getElementById('chessSidebarBackdrop');
            if (homeBackdrop) homeBackdrop.classList.remove('active');
            // Hide gambit overlay if open
            const gambitOverlay2 = document.getElementById('gambitOverlay');
            if (gambitOverlay2) gambitOverlay2.style.display = 'none';
            _gambitDeclinedThisMove = false;
            // Hide profile page
            const profilePage = document.getElementById('profileStatsModal');
            if (profilePage) profilePage.style.display = 'none';
            // Populate home stats if logged in
            window.updateHomeStats();
        };
        
        window.updateHomeStats = function() {
            const wins = safeStorage.getInt('wins', 0);
            const losses = safeStorage.getInt('losses', 0);
            const draws = safeStorage.getInt('draws', 0);
            const elo = safeStorage.getInt('userELO', 0);
            const gamesPlayed = safeStorage.getInt('gamesPlayed', 0);
            const displayName = safeStorage.get('displayName', '');
            const streak = safeStorage.getInt('dailyStreak', 0);
            
            // Greeting
            const greeting = document.getElementById('homeGreeting');
            if (greeting) {
                if (displayName) {
                    greeting.textContent = 'Welcome back, ' + displayName;
                } else {
                    greeting.textContent = 'Welcome to Chess';
                }
            }
            
            // Header stats
            const headerELO = document.getElementById('homeHeaderELO');
            if (headerELO) headerELO.textContent = elo || '—';
            
            const headerWinRate = document.getElementById('homeHeaderWinRate');
            if (headerWinRate && gamesPlayed > 0) {
                const rate = Math.round((wins / gamesPlayed) * 100);
                headerWinRate.textContent = rate + '% win rate';
            }
            
            // Stats pills
            const streakEl = document.getElementById('homeStreak');
            if (streakEl) streakEl.textContent = streak || '0';
            
            const gamesTotal = document.getElementById('homeGamesTotal');
            if (gamesTotal) gamesTotal.textContent = gamesPlayed;
            
            const puzzlesEl = document.getElementById('homePuzzles');
            if (puzzlesEl) puzzlesEl.textContent = safeStorage.getInt('puzzlesSolved', 0);
            
            // Stats column
            const statGames = document.getElementById('homeStatGames');
            if (statGames) statGames.textContent = gamesPlayed;
            
            const statWins = document.getElementById('homeStatWins');
            if (statWins) statWins.textContent = wins;
            
            const statLosses = document.getElementById('homeStatLosses');
            if (statLosses) statLosses.textContent = losses;
            
            const statDraws = document.getElementById('homeStatDraws');
            if (statDraws) statDraws.textContent = draws;
            
            const statWinRate = document.getElementById('homeStatWinRate');
            if (statWinRate) {
                if (gamesPlayed > 0) {
                    statWinRate.textContent = Math.round((wins / gamesPlayed) * 100) + '%';
                } else {
                    statWinRate.textContent = '—%';
                }
            }
            
            // Welcome message: show only for new users (no games played)
            const welcomeMsg = document.getElementById('homeWelcomeMsg');
            if (welcomeMsg) {
                welcomeMsg.style.display = gamesPlayed === 0 ? 'block' : 'none';
            }
            
            // Profile picture — restore saved avatar to home screen header
            const homeAvatar = document.getElementById('homeAvatar');
            const savedPic = safeStorage.get('profilePicture', '');
            if (homeAvatar && savedPic) {
                homeAvatar.innerHTML = `<img src="${savedPic}" style="width: 100%; height: 100%; object-fit: cover;" alt="Profile">`;
                homeAvatar.style.display = 'block'; // override grid
            }
        };
        
        window.showQuickMatch = () => {
            // Hide home section
            const homeSection = document.getElementById('homeSection');
            if (homeSection) homeSection.style.display = 'none';
            // Hide learn section
            const learnSection = document.getElementById('learnSection');
            if (learnSection) learnSection.style.display = 'none';
            // Hide profile page
            const profilePage = document.getElementById('profileStatsModal');
            if (profilePage) profilePage.style.display = 'none';
            // Show game container
            const container = document.querySelector('.container');
            if (container) container.style.display = '';
            // Show right sidebar only (no Boss Battle left panel)
            const chessSidebar = document.getElementById('chessSidebar');
            if (chessSidebar) {
                chessSidebar.style.display = 'block';
                // Trigger slide-in animation
                requestAnimationFrame(() => chessSidebar.classList.add('sidebar-visible'));
            }
            // Show backdrop overlay
            const backdrop = document.getElementById('chessSidebarBackdrop');
            if (backdrop) backdrop.classList.add('active');
            // Hide Boss Battle left panel
            const playSection = document.getElementById('playSection');
            if (playSection) playSection.style.display = 'none';
            // Close play submenu
            const submenu = document.getElementById('playSubmenu');
            const arrow = document.getElementById('playArrow');
            const playMenu = document.getElementById('menuPlay');
            if (submenu) submenu.style.display = 'none';
            if (arrow) arrow.style.transform = 'rotate(0deg)';
            if (playMenu) playMenu.style.background = 'rgba(255, 255, 255, 0.08)';
            // Hide bot sections in sidebar, show only online play
            const botSection = document.getElementById('sidebarBotSection');
            if (botSection) botSection.style.display = 'none';
            const onlineSection = document.getElementById('sidebarOnlineSection');
            if (onlineSection) onlineSection.style.display = '';
            const sidebarTitle = document.getElementById('sidebarTitle');
            if (sidebarTitle) sidebarTitle.textContent = '🌐 Quick Match';
        };

        window.showPlaySection = () => {
            const isMobile = window.innerWidth <= 768;
            // Hide home section
            const homeSection = document.getElementById('homeSection');
            if (homeSection) homeSection.style.display = 'none';
            // Hide learn section if open
            const learnSection = document.getElementById('learnSection');
            if (learnSection) learnSection.style.display = 'none';
            // Hide profile page
            const profilePage = document.getElementById('profileStatsModal');
            if (profilePage) profilePage.style.display = 'none';
            // Show game container if hidden
            const container = document.querySelector('.container');
            if (container) container.style.display = '';
            // Show Chess.com-style right sidebar for Boss Battle
            const chessSidebar = document.getElementById('chessSidebar');
            if (chessSidebar) {
                chessSidebar.style.display = 'block';
                // Trigger slide-in animation
                requestAnimationFrame(() => chessSidebar.classList.add('sidebar-visible'));
            }
            // Show backdrop overlay
            const backdrop = document.getElementById('chessSidebarBackdrop');
            if (backdrop) backdrop.classList.add('active');
            // Restore bot sections, hide online section
            const botSection = document.getElementById('sidebarBotSection');
            if (botSection) botSection.style.display = '';
            const onlineSection = document.getElementById('sidebarOnlineSection');
            if (onlineSection) onlineSection.style.display = 'none';
            const sidebarTitle = document.getElementById('sidebarTitle');
            if (sidebarTitle) sidebarTitle.textContent = '♟️ Play Bots';
        };
        
        window.closePlaySection = () => {
            const playSectionEl = document.getElementById('playSection');
            if (playSectionEl) playSectionEl.style.display = 'none';
            // Hide Chess.com-style right sidebar when closing Boss Battle
            const chessSidebar = document.getElementById('chessSidebar');
            if (chessSidebar) {
                chessSidebar.classList.remove('sidebar-visible');
                // Wait for slide-out animation, then hide
                setTimeout(() => {
                    if (!chessSidebar.classList.contains('sidebar-visible')) {
                        chessSidebar.style.display = 'none';
                    }
                }, 350);
            }
            // Hide backdrop
            const backdrop = document.getElementById('chessSidebarBackdrop');
            if (backdrop) backdrop.classList.remove('active');
            // Hide gambit overlay if open
            const gambitOverlay = document.getElementById('gambitOverlay');
            if (gambitOverlay) gambitOverlay.style.display = 'none';
            _gambitDeclinedThisMove = false;
            // Close submenu
            const submenu = document.getElementById('playSubmenu');
            if (submenu) submenu.style.display = 'none';
            const playArrow = document.getElementById('playArrow');
            if (playArrow) playArrow.style.transform = 'rotate(0deg)';
            const menuPlay = document.getElementById('menuPlay');
            if (menuPlay) menuPlay.style.background = 'rgba(255, 255, 255, 0.08)';
            // Restore bot sections for next Boss Battle open
            const botSection = document.getElementById('sidebarBotSection');
            if (botSection) botSection.style.display = '';
            const onlineSection = document.getElementById('sidebarOnlineSection');
            if (onlineSection) onlineSection.style.display = 'none';
            const sidebarTitle = document.getElementById('sidebarTitle');
            if (sidebarTitle) sidebarTitle.textContent = '♟️ Play Bots';
        };

        // ── Gambit overlay handlers (called from HTML onclick) ──
        window.acceptGambit = () => {
            if (window.chessGame) window.chessGame._handleGambitAccept();
        };
        window.declineGambit = () => {
            if (window.chessGame) window.chessGame._handleGambitDecline();
        };
        
        window.showPracticeSection = () => {
            // Hide learn section if open
            const learnSection = document.getElementById('learnSection');
            if (learnSection) learnSection.style.display = 'none';
            // Hide profile page
            const profilePage = document.getElementById('profileStatsModal');
            if (profilePage) profilePage.style.display = 'none';
            document.getElementById('practiceSection').style.display = 'block';
            // Hide Chess.com-style right sidebar
            const chessSidebar = document.getElementById('chessSidebar');
            if (chessSidebar) chessSidebar.style.display = 'none';
        };
        
        window.closePracticeSection = () => {
            document.getElementById('practiceSection').style.display = 'none';
            // Show Chess.com-style right sidebar
            const chessSidebar = document.getElementById('chessSidebar');
            if (chessSidebar) chessSidebar.style.display = 'block';
            // Close submenu
            document.getElementById('playSubmenu').style.display = 'none';
            document.getElementById('playArrow').style.transform = 'rotate(0deg)';
            document.getElementById('menuPlay').style.background = 'rgba(255, 255, 255, 0.08)';
        };
        
        window.showLearnSection = () => {
            // Hide other sections first to prevent overlaps
            const practiceSection = document.getElementById('practiceSection');
            if (practiceSection) practiceSection.style.display = 'none';
            const chessSidebar = document.getElementById('chessSidebar');
            if (chessSidebar) chessSidebar.style.display = 'none';
            const playSection = document.getElementById('playSection');
            if (playSection) playSection.style.display = 'none';
            // Hide profile page
            const profilePage = document.getElementById('profileStatsModal');
            if (profilePage) profilePage.style.display = 'none';
            const learnSection = document.getElementById('learnSection');
            learnSection.style.display = 'block';
            // Render the openings
            if (window.renderLearnSection) {
                window.renderLearnSection();
            }
            // Add click-outside handler to close learn section
            learnSection.onclick = function(e) {
                if (e.target === learnSection) {
                    window.closeLearnSection();
                }
            };
        };
        
        window.updateEngineElo = (value) => {
            document.getElementById('engineEloDisplay').textContent = value;
        };
        
        window.setEngineElo = (elo) => {
            document.getElementById('engineEloSlider').value = elo;
            document.getElementById('engineEloDisplay').textContent = elo;
        };
        
        window.selectBoss = (boss) => {
            window.chessGame.selectedBot = boss;
            
            // Update the selected bot display at the top
            const selectedDisplay = document.getElementById('selectedBotDisplay');
            if (selectedDisplay) {
                const botInfo = {
                    god: { emoji: '🤖', name: 'THE ONE ABOVE ALL', info: 'Expert | 2800+' },
                    mrstong: { emoji: '👩', name: 'Mrs. Tong', info: 'Int-Adv | 1800-2000' },
                    tester: { emoji: '🧪', name: 'The Tester', info: 'Estimate ELO' }
                };
                
                const info = botInfo[boss] || botInfo.god;
                selectedDisplay.innerHTML = `
                    <div style="font-size: 48px; margin-bottom: 8px;">${info.emoji}</div>
                    <div style="color: #fff; font-weight: 700; font-size: 18px; margin-bottom: 4px;">${info.name}</div>
                    <div style="color: rgba(255, 255, 255, 0.6); font-size: 14px;">${info.info}</div>
                `;
            }
            
            // Update boss card selection
            document.querySelectorAll('.boss-option').forEach(el => {
                el.style.borderColor = 'transparent';
                el.style.background = 'rgba(255, 255, 255, 0.05)';
            });
            if (event && event.currentTarget) {
                event.currentTarget.style.borderColor = '#4CAF50';
                event.currentTarget.style.background = 'rgba(76, 175, 80, 0.2)';
            }
            
            // Check if ready to enable button
            window.chessGame.checkBossBattleReady();
        };
        
        // Add click handlers to boss options
        document.querySelectorAll('.boss-option').forEach(option => {
            option.addEventListener('click', function() {
                const boss = this.getAttribute('onclick').match(/'([^']+)'/)[1];
                window.selectBoss(boss);
            });
        });
        
        // Add event listeners to Chess.com sidebar dropdowns
        const sidebarTimeSelect = document.querySelector('#chessSidebar #timeSelect');
        const sidebarColorSelect = document.querySelector('#chessSidebar #colorSelect');
        
        if (sidebarTimeSelect) {
            sidebarTimeSelect.addEventListener('change', () => {
                if (window.chessGame) window.chessGame.checkBossBattleReady();
            });
        }
        
        if (sidebarColorSelect) {
            sidebarColorSelect.addEventListener('change', () => {
                if (window.chessGame) window.chessGame.checkBossBattleReady();
            });
        }
        
        // Boss battle start button - handle BOTH Chess.com sidebar and Boss Battle section
        const sidebarStartBtn = document.getElementById('sidebarStartGameBtn');
        const playStartBtn = document.getElementById('startGameBtn');
        
        [sidebarStartBtn, playStartBtn].forEach(btn => {
            if (!btn) return;
            btn.onclick = function(e) {
                e.preventDefault();
                
                const chessSidebar = document.getElementById('chessSidebar');
                const playSection = document.getElementById('playSection');
                
                let timeSelect, colorSelect;
                
                // Determine which UI is active (check visibility)
                const sidebarVisible = chessSidebar && chessSidebar.offsetParent !== null;
                const playVisible = playSection && playSection.offsetParent !== null;
                
                if (sidebarVisible) {
                    timeSelect = document.getElementById('sidebarTimeSelect');
                    colorSelect = document.getElementById('sidebarColorSelect');
                } else if (playVisible) {
                    timeSelect = document.getElementById('timeSelect');
                    colorSelect = document.getElementById('colorSelect');
                } else {
                    timeSelect = document.getElementById('sidebarTimeSelect');
                    colorSelect = document.getElementById('sidebarColorSelect');
                }
                
                
                if (window.chessGame && window.chessGame.selectedBot && timeSelect && timeSelect.value) {
                    window.chessGame.timerMode = timeSelect.value;
                    window.chessGame.playerColor = colorSelect.value || 'w';
                    if (window.chessGame.playerColor === 'random') {
                        window.chessGame.playerColor = Math.random() < 0.5 ? 'w' : 'b';
                    }
                    
                    // Ensure AudioContext is ready during user gesture (browser audio policy)
                    window.chessGame.ensureAudioContext();
                    
                    // Hide both UIs and any open modals
                    if (chessSidebar) chessSidebar.style.display = 'none';
                    if (playSection) playSection.style.display = 'none';
                    // Close import modal if open (prevents accidental overlay during gameplay)
                    const importModal = document.getElementById('importModal');
                    if (importModal) importModal.style.display = 'none';
                    
                    window.chessGame.updateBotDisplay();
                    window.chessGame.startGame();
                } else {
                    console.error('❌ Cannot start game - missing requirements');
                }
            }
        });
        
        // Practice start button
        const practiceBtn = document.getElementById('startPracticeBtn');
        if (practiceBtn) {
            practiceBtn.addEventListener('click', () => {
            const elo = parseInt(document.getElementById('engineEloSlider').value);
            const timeMode = document.getElementById('practiceTimeSelect').value;
            const colorSelect = document.getElementById('practiceColorSelect').value;
            
            
            // Close practice section first
            closePracticeSection();
            // Hide Chess.com sidebar when starting practice
            const chessSidebar = document.getElementById('chessSidebar');
            if (chessSidebar) chessSidebar.style.display = 'none';
            
            // Set game configuration
            this.gameMode = 'practice';
            this.engineElo = elo;
            this.selectedBot = null;
            this.playerColor = colorSelect === 'random' ? (Math.random() < 0.5 ? 'w' : 'b') : colorSelect;
            
            // Set Stockfish Skill Level based on ELO
            const skillLevel = this.getSkillLevel(elo);
            
            if (this.stockfish) {
                this.stockfish.postMessage(`setoption name Skill Level value ${skillLevel}`);
            }
            
            // Reset and initialize game
            this.resetGame();
            
            // Set time control - use timerMode to match startGame() expectations
            if (timeMode === 'rapid') {
                this.timerMode = 'rapid';
            } else if (timeMode === 'blitz') {
                this.timerMode = 'blitz';
            } else {
                this.timerMode = 'infinite';
            }
            
            // Update display
            document.getElementById('botName').textContent = 'Engine';
            document.getElementById('botAvatar').textContent = '🤖';
            document.getElementById('botRating').textContent = `Rating: ${elo}`;
            
            // Hide chat section in practice mode
            if (document.getElementById('botChatSection')) {
                document.getElementById('botChatSection').style.display = 'none';
            }
            if (document.getElementById('chatBotName')) {
                document.getElementById('chatBotName').textContent = '🤖 Engine';
            }
            
            // Show/hide chat based on game mode (hide in practice mode)
            if (this.gameMode === 'practice') {
                document.getElementById('botChatSection').style.display = 'none';
            } else {
                document.getElementById('botChatSection').style.display = 'block';
            }
            
            // Show/hide timers based on mode
            if (this.timerMode === 'infinite') {
                document.getElementById('botTimer').style.display = 'none';
                document.getElementById('playerTimer').style.display = 'none';
            } else {
                document.getElementById('botTimer').style.display = 'block';
                document.getElementById('playerTimer').style.display = 'block';
            }
            
            // Enable undo button in all game modes
            document.getElementById('undoBtn').disabled = false;
            document.getElementById('undoBtn').style.opacity = '1';
            document.getElementById('undoBtn').style.cursor = 'pointer';
                    
            // Start the game properly
            this.ensureAudioContext(); // prime AudioContext during user gesture
            this.updateBotDisplay();
            this.startGame();
            
            });
        } else {
            console.error('Practice button not found!');
        }
        
        // Enable start button when time and color are selected
        document.getElementById('sidebarTimeSelect').addEventListener('change', () => this.checkBossBattleReady());
        document.getElementById('sidebarColorSelect').addEventListener('change', () => this.checkBossBattleReady());
        // Also wire playSection (left Boss Battle panel) dropdowns
        const playTime = document.getElementById('timeSelect');
        const playColor = document.getElementById('colorSelect');
        if (playTime) playTime.addEventListener('change', () => this.checkBossBattleReady());
        if (playColor) playColor.addEventListener('change', () => this.checkBossBattleReady());
        
        // Rating modal close button
        document.getElementById('closeRatingModal').addEventListener('click', () => {
            document.getElementById('ratingModal').style.display = 'none';
        });
        
        // Chat functionality
        document.getElementById('chatSend').addEventListener('click', () => this.sendPlayerMessage());
        document.getElementById('chatInput').addEventListener('keypress', (e) => {
            if (e.key === 'Enter') {
                this.sendPlayerMessage();
            }
        });
        
        // Navigation controls
        document.getElementById('navFirst').addEventListener('click', () => this.navToMove(0));
        document.getElementById('navPrev').addEventListener('click', () => {
            const idx = this.currentMoveIndex === -1 ? this.moveHistory.length - 1 : this.currentMoveIndex;
            if (idx > 0) this.navToMove(idx - 1);
        });
        document.getElementById('navNext').addEventListener('click', () => {
            const idx = this.currentMoveIndex === -1 ? this.moveHistory.length - 1 : this.currentMoveIndex;
            if (idx < this.moveHistory.length - 1) this.navToMove(idx + 1);
        });
        document.getElementById('navLast').addEventListener('click', () => {
            const idx = this.currentMoveIndex === -1 ? this.moveHistory.length - 1 : this.currentMoveIndex;
            if (idx < this.moveHistory.length - 1) this.navToMove(this.moveHistory.length - 1);
        });
        document.getElementById('navPlay').addEventListener('click', () => this.toggleAutoPlay());
        
        // Review panel nav buttons (duplicate for analysis mode)
        const navFirstR = document.getElementById('navFirstReview');
        const navPrevR = document.getElementById('navPrevReview');
        const navNextR = document.getElementById('navNextReview');
        const navLastR = document.getElementById('navLastReview');
        if (navFirstR) navFirstR.addEventListener('click', () => this.navToMove(0));
        if (navPrevR) navPrevR.addEventListener('click', () => {
            const idx = this.currentMoveIndex === -1 ? this.moveHistory.length - 1 : this.currentMoveIndex;
            if (idx > 0) this.navToMove(idx - 1);
        });
        if (navNextR) navNextR.addEventListener('click', () => {
            const idx = this.currentMoveIndex === -1 ? this.moveHistory.length - 1 : this.currentMoveIndex;
            if (idx < this.moveHistory.length - 1) this.navToMove(idx + 1);
        });
        if (navLastR) navLastR.addEventListener('click', () => {
            const idx = this.currentMoveIndex === -1 ? this.moveHistory.length - 1 : this.currentMoveIndex;
            if (idx < this.moveHistory.length - 1) this.navToMove(this.moveHistory.length - 1);
        });
        
        // Annotation popup buttons
        document.getElementById('retryMoveBtn').addEventListener('click', () => {
            if (this.pendingRetryIndex !== undefined) {
                this.navToMove(this.pendingRetryIndex);
                document.getElementById('annotationPopup').style.display = 'none';
            } else {
            }
        });
        document.getElementById('closeAnnotationBtn').addEventListener('click', () => {
            document.getElementById('annotationPopup').style.display = 'none';
        });
        
        // Review tab switching
        document.querySelectorAll('.review-tab').forEach(tab => {
            tab.addEventListener('click', () => {
                document.querySelectorAll('.review-tab').forEach(t => t.classList.remove('review-tab-active'));
                tab.classList.add('review-tab-active');
                const tabName = tab.dataset.tab;
                const isReport = tabName === 'report';
                // Keep boss-bot chat hidden even on Report tab
                const isBossBot = this.selectedBot && this.selectedBot !== 'tester';
                document.getElementById('reviewChat').style.display = (isReport && !isBossBot) ? '' : 'none';
                document.getElementById('reviewSummary').style.display = isReport ? '' : 'none';
                document.getElementById('reviewRatingTable').style.display = isReport ? '' : 'none';
                document.getElementById('reviewAccuracies').style.display = isReport ? '' : 'none';
                document.getElementById('evalGraph').style.display = isReport ? 'none' : '';
                document.getElementById('navControls').style.display = isReport ? 'none' : '';
            });
        });
        
    }

    async analyzeGame() {
        
        // Guard: prevent concurrent analysis runs (race condition protection)
        if (this._analyzing) {
            console.warn('⚠️ Analysis already in progress, skipping duplicate call');
            return;
        }
        this._analyzing = true;
        
        try {
            
        // Initialize analysis engine only when needed
        if (!this.analysisEngine) {
            // initAnalysisEngine() tries NNUE first, falls back to classic Worker
            this.analysisEngine = await this.initAnalysisEngine();
            if (!this.analysisEngine) {
                alert('Failed to initialize chess engine for analysis.');
                this._analyzing = false;
                return;
            }
            this.analyzer = new ChessAnalyzer(this.chess, this.analysisEngine);
        }

        if (this.moveHistory.length === 0) {
            alert('No moves to analyze yet! Make some moves first.');
            this._analyzing = false;
            return;
        }
        
        this.moveAnalyses = [];
        
        // Store original game data for replay functionality
        this.originalMoveHistory = JSON.parse(JSON.stringify(this.moveHistory));
        this.originalMoveAnalyses = null;  // Will be set after analysis completes
        
        // Show analysis progress in sidebar
        const statusEl = document.getElementById('analysisStatus');
        const statusText = document.getElementById('analysisStatusText');
        const statusIcon = document.getElementById('analysisStatusIcon');
        const moveTitle = document.getElementById('moveHistoryTitle');
        const totalMoves = this.moveHistory.length;
        if (statusEl) statusEl.style.display = 'flex';
        if (moveTitle) moveTitle.textContent = 'Analyzing...';
        
        // Analyze each move
        for (let i = 0; i < this.moveHistory.length; i++) {
            try {
                const moveData = this.moveHistory[i];
                
                // Update progress in sidebar
                if (statusText) statusText.textContent = `Analyzing move ${i + 1} of ${totalMoves}...`;
                if (statusIcon) statusIcon.textContent = '⏳';
                
                const analysis = await this.analyzer.analyzeMove(
                    moveData.move,
                    moveData.fenBefore,
                    moveData.fenAfter,
                    i  // Pass move index for book move detection
                );
                
                this.moveAnalyses.push(analysis);
                this.movesAnalyzed = i + 1;
            } catch (error) {
                console.error(`Error analyzing move ${i + 1}:`, error);
                // Add a fallback analysis for this move
                this.moveAnalyses.push({
                    move: this.moveHistory[i].move.san,
                    classification: 'good',
                    description: 'Move analysis failed',
                    suggestedMove: null,
                    evalBefore: 0,
                    evalAfter: 0,
                    evalChange: 0,
                    pointLoss: 0,
                    moveAccuracy: 0
                });
                this.movesAnalyzed = i + 1;
            }
        }

        // Hide analysis progress, show completion
        if (statusEl) statusEl.style.display = 'none';
        if (moveTitle) moveTitle.textContent = 'Moves';

        // Store original analyses for replay functionality
        this.originalMoveAnalyses = JSON.parse(JSON.stringify(this.moveAnalyses));
        
        // Extract evaluations and annotations for enhanced display
        this.evaluations = this.moveAnalyses.map(a => a.evaluation || 0);
        this.annotations = this.moveAnalyses.map(a => a.classification || 'good');
        
        // Enable analysis mode
        this.analysisMode = true;
        this.currentMoveIndex = this.moveHistory.length - 1;
        
        // Show evaluation graph and navigation
        document.getElementById('evalGraph').style.display = 'block';
        document.getElementById('navControls').style.display = 'flex';
        

        // Draw evaluation graph
        this.drawEvaluationGraph();
        this.updateNavButtons();

        // Re-render move list with annotations
        this.updateMoveList();
        
        // Show Game Review panel
        this.updateGameReview(this.currentMoveIndex);
        
        // Show the game review panel
        document.getElementById('gameReviewPanel').style.display = 'block';
        } finally {
            this._analyzing = false;
        }
    }

    // ─── Game Import Methods ────────────────────────────────────────────────

    /** Parse PGN string and populate moveHistory + board */
    async importPGN(pgnString) {
        if (!pgnString || !pgnString.trim()) {
            alert('Please paste PGN data first.');
            return false;
        }
        try {
            // Reset the board and load PGN
            this.chess.reset();
            const result = this.chess.load_pgn(pgnString);
            if (!result) {
                alert('Invalid PGN. Please check the data and try again.');
                return false;
            }

            // Extract header info
            const header = this.chess.header();
            const whiteName = header['White'] || 'White';
            const blackName = header['Black'] || 'Black';
            const resultStr = header['Result'] || '*';

            // Clear existing state
            this.moveHistory = [];
            this.moveAnalyses = [];
            this.analysisMode = false;
            this.currentMoveIndex = -1;

            // Get all moves from PGN
            const moves = this.chess.history({ verbose: true });
            if (moves.length === 0) {
                alert('No moves found in PGN.');
                return false;
            }

            // Build moveHistory by replaying moves from start
            this.chess.reset();
            for (let i = 0; i < moves.length; i++) {
                const fenBefore = this.chess.fen();
                const move = this.chess.move(moves[i].san);
                if (move) {
                    this.moveHistory.push({
                        move: move,
                        fenBefore: fenBefore,
                        fenAfter: this.chess.fen()
                    });
                }
            }

            // Render board at final position
            this.renderBoard();
            this.updateMoveList();

            // Show game result in status (don't call updateStatus which triggers game-over modals)
            if (this.chess.game_over()) {
                if (this.chess.in_checkmate()) {
                    this.statusDisplay.textContent = 'Game ended in checkmate';
                } else if (this.chess.in_draw()) {
                    this.statusDisplay.textContent = 'Game ended in a draw';
                } else if (this.chess.in_stalemate()) {
                    this.statusDisplay.textContent = 'Game ended in stalemate';
                }
            } else {
                this.statusDisplay.textContent = 'Game imported — ready for analysis';
            }

            // Show imported game info
            const gameDetails = document.getElementById('importedGameDetails');
            if (gameDetails) {
                const ratingInfo = header['WhiteElo'] || header['BlackElo']
                    ? ' | Ratings: ' + (header['WhiteElo'] || '?') + ' vs ' + (header['BlackElo'] || '?')
                    : '';
                gameDetails.innerHTML = '<strong>' + whiteName + '</strong> vs <strong>' + blackName + '</strong>'
                    + ' | ' + moves.length + ' moves'
                    + ' | ' + resultStr
                    + ratingInfo;
                document.getElementById('importedGameInfo').style.display = 'block';
            }

            // Enable analyze button
            const analyzeBtn = document.getElementById('analyzeImportedBtn');
            if (analyzeBtn) analyzeBtn.style.display = 'block';

            // Store PGN header info
            this._importedGame = { whiteName, blackName, result: resultStr, header };
            this._isImportedGame = true;

            console.log('PGN loaded: ' + whiteName + ' vs ' + blackName + ', ' + moves.length + ' moves');
            return true;
        } catch (error) {
            console.error('PGN import error:', error);
            alert('Failed to parse PGN: ' + error.message);
            return false;
        }
    }

    /** Fetch recent games from chess.com public API for a username */
    async fetchChesscomGames(username) {
        if (!username || !username.trim()) {
            throw new Error('Please enter a Chess.com username.');
        }
        const cleanUser = username.trim().toLowerCase();
        const allGames = [];

        // --- Step 1: Build current-month URL directly (bypass cache) ---
        const now = new Date();
        const currentMonthUrl = 'https://api.chess.com/pub/player/' + cleanUser
            + '/games/' + now.getFullYear() + '/' + String(now.getMonth() + 1).padStart(2, '0')
            + '?_t=' + Date.now();
        try {
            const res = await fetch(currentMonthUrl);
            if (res.ok) {
                const data = await res.json();
                if (data.games && data.games.length > 0) {
                    allGames.push(...data.games);
                }
            }
        } catch (e) { /* ignore current-month fetch errors */ }

        // --- Step 2: Walk backwards through known archives for older months ---
        try {
            const archivesRes = await fetch('https://api.chess.com/pub/player/' + cleanUser + '/games/archives');
            if (archivesRes.ok) {
                const archivesData = await archivesRes.json();
                const archives = archivesData.archives || [];
                const MAX_ARCHIVES = 6;
                const MIN_GAMES = 100;
                const currentMonthPattern = '/' + now.getFullYear() + '/' + String(now.getMonth() + 1).padStart(2, '0');
                for (let i = archives.length - 1; i >= 0 && allGames.length < MIN_GAMES && (archives.length - 1 - i) < MAX_ARCHIVES; i--) {
                    if (archives[i].endsWith(currentMonthPattern)) continue;
                    const gamesRes = await fetch(archives[i] + '?_t=' + Date.now());
                    if (gamesRes.ok) {
                        const gamesData = await gamesRes.json();
                        if (gamesData.games) allGames.push(...gamesData.games);
                    }
                }
            }
        } catch (e) { /* ignore archives fetch errors */ }

        // Sort newest-first (chess.com returns oldest-first per month, and
        // we push months in reverse-chronological order, so the combined
        // array needs sorting to guarantee newest games appear first)
        allGames.sort((a, b) => (b.end_time || 0) - (a.end_time || 0));

        return allGames;
    }

    /** Show chess.com games in the import modal list */
    async loadChesscomGamesList(username) {
        const container = document.getElementById('chesscomGamesContainer');
        const listDiv = document.getElementById('chesscomGamesList');
        const loadingDiv = document.getElementById('chesscomLoading');
        const errorDiv = document.getElementById('chesscomError');

        if (!container) return;

        // Show loading
        container.innerHTML = '';
        if (loadingDiv) loadingDiv.style.display = 'block';
        if (listDiv) listDiv.style.display = 'none';
        if (errorDiv) errorDiv.style.display = 'none';

        try {
            const games = await this.fetchChesscomGames(username);
            if (loadingDiv) loadingDiv.style.display = 'none';

            if (!games || games.length === 0) {
                if (errorDiv) {
                    errorDiv.textContent = 'No recent games found. Try again in a few minutes — Chess.com may still be processing today\'s games.';
                    errorDiv.style.display = 'block';
                }
                return;
            }

            // Show most recent 50 games (already sorted newest-first by fetchChesscomGames)
            const totalGames = games.length;
            const maxGames = Math.min(totalGames, 50);
            let html = '';
            for (let i = 0; i < maxGames; i++) {
                const g = games[i];
                const white = g.white || {};
                const black = g.black || {};
                const whiteName = white.username || '?';
                const blackName = black.username || '?';
                const result = g.pgn ? ChessAnalyzer._getResultFromPGN(g.pgn) : '*';
                const date = g.end_time ? new Date(g.end_time * 1000).toLocaleDateString() : '';
                const timeClass = g.time_class || '';
                const isWin = result === '1-0' || result === '0-1';
                const isDraw = result === '1/2-1/2';
                let icon = isDraw ? '=' : (isWin ? (result === '1-0' ? '1-0' : '0-1') : '*');
                let resultClass = 'game-result-draw';
                if (result === '1-0') resultClass = 'game-result-win';
                else if (result === '0-1') resultClass = 'game-result-loss';

                html += '<div class="game-select-item" data-game-index="' + i + '">'
                    + '<span class="game-result-icon">' + icon + '</span>'
                    + '<div class="game-info">'
                    + '<div class="game-players">' + whiteName + ' vs ' + blackName + '</div>'
                    + '<div class="game-meta">' + timeClass + (date ? ' | ' + date : '') + '</div>'
                    + '</div>'
                    + '<span class="game-result ' + resultClass + '">' + result + '</span>'
                    + '</div>';
            }

            container.innerHTML = html;
            if (listDiv) listDiv.style.display = 'block';

            // Store game data for selection (already sorted newest-first)
            this._chesscomGames = [...games];

            // Add click handlers for game selection
            container.querySelectorAll('.game-select-item').forEach((el) => {
                el.addEventListener('click', () => {
                    container.querySelectorAll('.game-select-item').forEach((item) => {
                        item.classList.remove('selected');
                    });
                    el.classList.add('selected');
                    const idx = parseInt(el.dataset.gameIndex);
                    this._selectedChesscomGameIdx = idx;
                    this._loadChesscomGamePreview(idx);
                });
            });

        } catch (error) {
            if (loadingDiv) loadingDiv.style.display = 'none';
            if (errorDiv) {
                errorDiv.textContent = error.message;
                errorDiv.style.display = 'block';
            }
        }
    }

    /** Preview a selected chess.com game (load PGN into preview) */
    _loadChesscomGamePreview(index) {
        const games = this._chesscomGames;
        if (!games || index < 0 || index >= games.length) return;
        const game = games[index];

        // Show game info
        const gameDetails = document.getElementById('importedGameDetails');
        const gameInfo = document.getElementById('importedGameInfo');
        if (gameDetails && gameInfo) {
            const white = game.white || {};
            const black = game.black || {};
            const whiteName = white.username || '?';
            const blackName = black.username || '?';
            const whiteRating = white.rating || '?';
            const blackRating = black.rating || '?';
            const result = game.pgn ? ChessAnalyzer._getResultFromPGN(game.pgn) : '*';
            const date = game.end_time ? new Date(game.end_time * 1000).toLocaleDateString() : '';
            const rules = game.rules || 'chess';

            let movesCount = 0;
            try {
                const tempChess = new Chess();
                if (game.pgn) tempChess.load_pgn(game.pgn);
                movesCount = tempChess.history().length;
            } catch (e) {}

            gameDetails.innerHTML = '<strong>' + whiteName + ' (' + whiteRating + ')</strong> vs <strong>'
                + blackName + ' (' + blackRating + ')</strong>'
                + ' | ' + movesCount + ' moves'
                + ' | ' + result
                + (date ? ' | ' + date : '');
            gameInfo.style.display = 'block';
        }

        // Enable analyze button
        const analyzeBtn = document.getElementById('analyzeImportedBtn');
        if (analyzeBtn) analyzeBtn.style.display = 'block';
    }

    /** Import a chess.com game (from API data) */
    async importChesscomGame(gameData) {
        if (!gameData || !gameData.pgn) {
            alert('No PGN data available for this game.');
            return false;
        }
        const success = await this.importPGN(gameData.pgn);
        if (success) {
            // Override _importedGame with chess.com API usernames (authoritative source)
            // PGN headers may be missing or malformed; chess.com API always has correct usernames
            const whiteUser = (gameData.white && gameData.white.username) || null;
            const blackUser = (gameData.black && gameData.black.username) || null;
            if (whiteUser || blackUser) {
                this._importedGame = {
                    ...this._importedGame,
                    whiteName: whiteUser || this._importedGame.whiteName,
                    blackName: blackUser || this._importedGame.blackName
                };
                // Also update the displayed game info
                const gameDetails = document.getElementById('importedGameDetails');
                if (gameDetails) {
                    const wn = whiteUser || this._importedGame.whiteName;
                    const bn = blackUser || this._importedGame.blackName;
                    const resultStr = this._importedGame.result || '*';
                    const header = this._importedGame.header || {};
                    const ratingInfo = header['WhiteElo'] || header['BlackElo']
                        ? ' | Ratings: ' + (header['WhiteElo'] || '?') + ' vs ' + (header['BlackElo'] || '?')
                        : '';
                    gameDetails.innerHTML = '<strong>' + wn + '</strong> vs <strong>' + bn + '</strong>'
                        + ' | ' + this.moveHistory.length + ' moves'
                        + ' | ' + resultStr
                        + ratingInfo;
                }
            }
            // Auto-analyze after chess.com game import
            console.log('🔍 Auto-analyzing imported chess.com game...');
            // Use a small delay to let the UI settle, then start analysis
            setTimeout(() => {
                try {
                    this.analyzeGame();
                } catch (e) {
                    console.error('Auto-analyze failed:', e);
                }
            }, 500);
        }
        return success;
    }

    /** Parse chess.com URL to extract game ID and fetch PGN */
    async importChesscomURL(url) {
        if (!url || !url.trim()) {
            alert('Please enter a Chess.com game URL.');
            return false;
        }
        // Match patterns: chess.com/game/live/123456, chess.com/game/daily/123456
        const match = url.trim().match(/chess\.com\/game\/(?:live|daily)\/(\d+)/i);
        if (!match) {
            alert('Invalid Chess.com game URL. Expected format: https://www.chess.com/game/live/...');
            return false;
        }
        const gameId = match[1];

        // Try the chess.com export API (CORS-friendly)
        try {
            const exportUrl = 'https://api.chess.com/pub/chess/game/' + gameId;
            const res = await fetch(exportUrl);
            let success = false;
            let apiData = null;  // Capture API response for usernames
            if (res.ok) {
                apiData = await res.json();
                if (apiData && apiData.pgn) {
                    success = await this.importPGN(apiData.pgn);
                }
            }
            if (!success) {
                // Fallback: try the export download endpoint
                const pgnUrl = 'https://www.chess.com/game/download/' + gameId;
                const pgnRes = await fetch(pgnUrl);
                if (pgnRes.ok) {
                    const pgnText = await pgnRes.text();
                    success = await this.importPGN(pgnText);
                }
            }
            if (success) {
                // Override _importedGame with chess.com API usernames (more reliable than PGN headers)
                if (apiData) {
                    const whiteUser = (apiData.white && apiData.white.username) || null;
                    const blackUser = (apiData.black && apiData.black.username) || null;
                    if (whiteUser || blackUser) {
                        this._importedGame = {
                            ...this._importedGame,
                            whiteName: whiteUser || this._importedGame.whiteName,
                            blackName: blackUser || this._importedGame.blackName
                        };
                        // Also update the displayed game info
                        const gameDetails = document.getElementById('importedGameDetails');
                        if (gameDetails) {
                            const wn = whiteUser || this._importedGame.whiteName;
                            const bn = blackUser || this._importedGame.blackName;
                            const resultStr = this._importedGame.result || '*';
                            const header = this._importedGame.header || {};
                            const ratingInfo = header['WhiteElo'] || header['BlackElo']
                                ? ' | Ratings: ' + (header['WhiteElo'] || '?') + ' vs ' + (header['BlackElo'] || '?')
                                : '';
                            gameDetails.innerHTML = '<strong>' + wn + '</strong> vs <strong>' + bn + '</strong>'
                                + ' | ' + this.moveHistory.length + ' moves'
                                + ' | ' + resultStr
                                + ratingInfo;
                        }
                    }
                }
                // Close import modal and auto-analyze
                const modal = document.getElementById('importModal');
                if (modal) modal.style.display = 'none';
                // Delay to let the board render, then start analysis
                console.log('🔍 Auto-analyzing game from chess.com URL...');
                setTimeout(() => {
                    try {
                        this.analyzeGame();
                    } catch (e) {
                        console.error('Auto-analyze failed:', e);
                    }
                }, 500);
                return true;
            }
            alert('Could not fetch game from Chess.com. The game may be private or the URL is invalid.');
            return false;
        } catch (error) {
            console.error('Chess.com URL import error:', error);
            alert('Failed to load game from URL: ' + error.message);
            return false;
        }
    }

    /** Import a chess.com game that was selected from the games list */
    async importSelectedChesscomGame() {
        const games = this._chesscomGames;
        const idx = this._selectedChesscomGameIdx;
        if (!games || idx === undefined || idx < 0 || idx >= games.length) {
            alert('Please select a game first.');
            return false;
        }
        return await this.importChesscomGame(games[idx]);
    }

    updateGameReview(index) {
        const chat = document.getElementById('reviewChat');
        const classIcon = document.getElementById('reviewClassificationIcon');
        const moveText = document.getElementById('reviewMoveText');
        const evalEl = document.getElementById('reviewEval');
        const descEl = document.getElementById('reviewDescription');
        const suggestEl = document.getElementById('reviewSuggestion');
        const statsContainer = document.getElementById('reviewSummaryStats');
        
        if (!this.moveAnalyses || !this.moveAnalyses[index]) {
            return;
        }
        
        const analysis = this.moveAnalyses[index];
        
        const icons = {
            'brilliant': '✨', 'critical': '!', 'best': '★',
            'excellent': '!', 'okay': '□', 'inaccuracy': '?!',
            'mistake': '?', 'blunder': '??', 'book': '📖',
            'forced': '□', 'great': '!', 'good': '✓', 'missedWin': '🎯'
        };
        
        const colors = {
            'brilliant': '#9c27b0', 'critical': '#5b8baf', 'best': '#00ff00',
            'excellent': '#00BCD4', 'okay': '#2196F3', 'inaccuracy': '#ffc107',
            'mistake': '#ff9800', 'blunder': '#f44336', 'book': '#8B7355',
            'forced': '#97af8b', 'great': '#4CAF50', 'good': '#888', 'missedWin': '#FFD700'
        };
        
        // Hide chat bubble when fighting bosses (menacing vibe)
        if (this.selectedBot && this.selectedBot !== 'tester') {
            chat.style.display = 'none';
        } else {
            chat.style.display = 'flex';
            classIcon.textContent = icons[analysis.classification] || '✓';
            moveText.textContent = analysis.move;
            moveText.style.color = colors[analysis.classification] || '#888';
            
            // Format evaluation
            const evalScore = analysis.evalAfter || 0;
            let evalText;
            if (evalScore > 0) {
                evalText = '+' + (evalScore / 100).toFixed(2);
                evalEl.style.color = '#81C784';
            } else if (evalScore < 0) {
                evalText = (evalScore / 100).toFixed(2);
                evalEl.style.color = '#e57373';
            } else {
                evalText = '0.00';
                evalEl.style.color = '#888';
            }
            evalEl.textContent = evalText;
            
            descEl.textContent = analysis.description || '';
            
            if (analysis.suggestedMove) {
                suggestEl.style.display = 'block';
                suggestEl.innerHTML = '\u{1F4A1} Better was <strong>' + analysis.suggestedMove + '</strong>';
            } else {
                suggestEl.style.display = 'none';
            }
        }
        
        // Update summary
        if (this.moveAnalyses && this.moveAnalyses.length > 0) {
            document.getElementById('reviewSummary').style.display = 'block';
            const counts = {};
            this.moveAnalyses.forEach((a, i) => {
                // For imported games, count all moves. For regular games, only player's moves.
                if (this._isImportedGame) {
                    counts[a.classification] = (counts[a.classification] || 0) + 1;
                } else {
                    const isWhiteMove = i % 2 === 0;
                    const isPlayerMove = (isWhiteMove && this.playerColor === 'w') || (!isWhiteMove && this.playerColor === 'b');
                    if (!isPlayerMove) return; // skip bot moves
                    counts[a.classification] = (counts[a.classification] || 0) + 1;
                }
            });
            
            const statConfig = [
                { key: 'brilliant', icon: '\u2728', label: 'Brilliant' },
                { key: 'best', icon: '\u2605', label: 'Best' },
                { key: 'excellent', icon: '!', label: 'Excellent' },
                { key: 'book', icon: '\u{1F4D6}', label: 'Book' },
                { key: 'good', icon: '\u2713', label: 'Good' },
                { key: 'inaccuracy', icon: '?!', label: 'Inaccuracy' },
                { key: 'mistake', icon: '?', label: 'Mistake' },
                { key: 'blunder', icon: '??', label: 'Blunder' },
                { key: 'missedWin', icon: '\u{1F3AF}', label: 'Missed Win' }
            ];
            
            let html = '';
            statConfig.forEach(stat => {
                if (counts[stat.key]) {
                    html += '<div class="stat-row"><span class="stat-label">' + stat.icon + ' ' + stat.label + '</span><span class="stat-value">' + counts[stat.key] + '</span></div>';
                }
            });
            statsContainer.innerHTML = html;
        }
        
        // Build rating breakdown table (player vs bot)
        this.buildRatingTable();
        
        // Build accuracies
        this.buildAccuracies();
    }

    buildRatingTable() {
        const tableBody = document.getElementById('ratingTableBody');
        const ratingTableEl = document.getElementById('reviewRatingTable');
        if (!tableBody || !this.moveAnalyses || this.moveAnalyses.length === 0) return;
        
        const playerLabel = document.getElementById('rtPlayerLabel');
        const botLabel = document.getElementById('rtBotLabel');
        if (this._isImportedGame) {
            const imported = this._importedGame || {};
            if (playerLabel) playerLabel.textContent = imported.whiteName || 'White';
            if (botLabel) botLabel.textContent = imported.blackName || 'Black';
        } else if (this.selectedBot) {
            if (playerLabel) playerLabel.textContent = 'You';
            if (botLabel) botLabel.textContent = this.selectedBot.charAt(0).toUpperCase() + this.selectedBot.slice(1);
        } else {
            if (playerLabel) playerLabel.textContent = 'White';
            if (botLabel) botLabel.textContent = 'Black';
        }
        
        // Separate moves by side: even indices = White, odd = Black
        const whiteMoves = [];
        const blackMoves = [];
        
        this.moveAnalyses.forEach((analysis, i) => {
            if (i % 2 === 0) {
                whiteMoves.push(analysis);
            } else {
                blackMoves.push(analysis);
            }
        });
        
        // For imported games, label as White/Black. For regular games, map by playerColor
        let sideAMoves, sideBMoves;
        if (this._isImportedGame) {
            sideAMoves = whiteMoves;
            sideBMoves = blackMoves;
        } else {
            const isPlayerWhite = this.playerColor === 'w';
            sideAMoves = isPlayerWhite ? whiteMoves : blackMoves;
            sideBMoves = isPlayerWhite ? blackMoves : whiteMoves;
        }
        
        // Count classifications per side
        const count = (arr, key) => arr.filter(a => a.classification === key).length;
        
        const categories = [
            { key: 'brilliant', icon: '\u2728', label: 'Brilliant' },
            { key: 'best', icon: '\u2605', label: 'Best' },
            { key: 'excellent', icon: '!', label: 'Excellent' },
            { key: 'book', icon: '\u{1F4D6}', label: 'Book' },
            { key: 'good', icon: '\u2713', label: 'Good' },
            { key: 'inaccuracy', icon: '?!', label: 'Inaccuracy' },
            { key: 'mistake', icon: '?', label: 'Mistake' },
            { key: 'blunder', icon: '??', label: 'Blunder' },
            { key: 'missedWin', icon: '\u{1F3AF}', label: 'Missed Win' }
        ];
        
        let html = '';
        categories.forEach(cat => {
            const sideACount = count(sideAMoves, cat.key);
            const sideBCount = count(sideBMoves, cat.key);
            if (sideACount > 0 || sideBCount > 0) {
                html += '<tr>' +
                    '<td><span class="rt-category-icon">' + cat.icon + '</span>' + cat.label + '</td>' +
                    '<td class="rt-count">' + sideACount + '</td>' +
                    '<td class="rt-count">' + sideBCount + '</td>' +
                    '</tr>';
            }
        });
        
        tableBody.innerHTML = html;
        ratingTableEl.style.display = 'block';
    }

    buildAccuracies() {
        const accuraciesContent = document.getElementById('accuraciesContent');
        const accuraciesEl = document.getElementById('reviewAccuracies');
        if (!accuraciesContent || !this.moveAnalyses || this.moveAnalyses.length === 0) return;
        
        // Separate moves by side: even indices = White, odd = Black
        const whiteMoves = [];
        const blackMoves = [];
        this.moveAnalyses.forEach((analysis, i) => {
            if (i % 2 === 0) { whiteMoves.push(analysis); }
            else { blackMoves.push(analysis); }
        });
        
        // For imported games: show White vs Black
        // For regular games: map white/black → player/bot based on playerColor
        let sideAMoves, sideBMoves, sideALabel, sideBLabel;
        if (this._isImportedGame) {
            const imported = this._importedGame || {};
            sideAMoves = whiteMoves;
            sideBMoves = blackMoves;
            sideALabel = imported.whiteName || 'White';
            sideBLabel = imported.blackName || 'Black';
        } else {
            const isPlayerWhite = this.playerColor === 'w';
            sideAMoves = isPlayerWhite ? whiteMoves : blackMoves;
            sideBMoves = isPlayerWhite ? blackMoves : whiteMoves;
            sideALabel = 'You';
            sideBLabel = this.selectedBot ? (this.selectedBot.charAt(0).toUpperCase() + this.selectedBot.slice(1)) : 'Bot';
        }
        
        /**
         * Chess.com CAPS-style accuracy calculation:
         * - Uses point-loss per move (how much winning chances dropped)
         * - Formula: accuracy = 103.16 * exp(-4 * pointLoss) - 3.17
         * - Per-move accuracy is averaged for final score
         * - Book/forced moves are excluded from average (always ~100%)
         */
        const calcCAPSAccuracy = (moves) => {
            if (moves.length === 0) return 0;
            // Only rate non-book, non-forced moves (book/forced are always accurate)
            const ratedMoves = moves.filter(m =>
                m.classification !== 'forced' && m.classification !== 'book'
            );
            if (ratedMoves.length === 0) return 100;
            // Compute per-move accuracy and average (chess.com approach)
            const accuracies = ratedMoves.map(m => {
                if (m.moveAccuracy !== undefined && m.moveAccuracy > 0) return m.moveAccuracy;
                // Fallback: compute from pointLoss if stored
                const pl = (m.pointLoss !== undefined) ? m.pointLoss : 0;
                return ChessAnalyzer.getMoveAccuracy(pl);
            });
            const avg = accuracies.reduce((s, a) => s + a, 0) / accuracies.length;
            return Math.round(Math.max(0, Math.min(100, avg)));
        };
        
        const playerAcc = calcCAPSAccuracy(sideAMoves);
        const botAcc = calcCAPSAccuracy(sideBMoves);
        
        // Color-code accuracy bars based on score
        const getAccColor = (pct) => {
            if (pct >= 90) return 'linear-gradient(90deg, #4CAF50, #81C784)';
            if (pct >= 80) return 'linear-gradient(90deg, #8BC34A, #AED581)';
            if (pct >= 70) return 'linear-gradient(90deg, #e8e0d4, #fff)';
            if (pct >= 60) return 'linear-gradient(90deg, #FFC107, #FFD54F)';
            return 'linear-gradient(90deg, #FF7043, #FF8A65)';
        };
        
        const barHtml =
            '<div class="accuracy-row">' +
                '<span class="accuracy-label">' + sideALabel + '</span>' +
                '<div class="accuracy-bar-track">' +
                    '<div class="accuracy-bar-fill" style="width:' + playerAcc + '%;background:' + getAccColor(playerAcc) + '"></div>' +
                '</div>' +
                '<span class="accuracy-pct">' + playerAcc + '%</span>' +
            '</div>' +
            '<div class="accuracy-row">' +
                '<span class="accuracy-label">' + sideBLabel + '</span>' +
                '<div class="accuracy-bar-track">' +
                    '<div class="accuracy-bar-fill" style="width:' + botAcc + '%;background:' + getAccColor(botAcc) + '"></div>' +
                '</div>' +
                '<span class="accuracy-pct">' + botAcc + '%</span>' +
            '</div>';
        
        accuraciesContent.innerHTML = barHtml;
        accuraciesEl.style.display = 'block';
    }

    showPositionAtMove(index) {
        
        // Use original analysis data if available (to support multiple replays)
        const analyses = this.originalMoveAnalyses || this.moveAnalyses;
        const analysis = analyses[index];
        
        // Check if this is a bot move (not player's move)
        const isWhiteMove = index % 2 === 0;
        const isPlayerMove = (isWhiteMove && this.playerColor === 'w') || (!isWhiteMove && this.playerColor === 'b');
        
        if (!isPlayerMove) {
            this.showBotMoveModal(analysis);
            return;
        }
        
        const isImprovable = analysis.classification === 'blunder' || 
                             analysis.classification === 'mistake' || 
                             analysis.classification === 'inaccuracy' ||
                             analysis.classification === 'missedWin';
        
        
        if (isImprovable && analysis.suggestedMove) {
            // Show popup for improvable moves with suggested move
            this.showBlunderReplayDialog(index, analysis);
        } else {
            // For good moves, just replay normally
            this.replayToMove(index, false);
        }
    }

    showBotMoveModal(analysis) {
        const modal = document.getElementById('botMoveModal');
        const message = document.getElementById('botMoveMessage');
        
        if (!modal || !message) {
            console.error('Bot move modal elements not found');
            return;
        }
        
        const classificationColors = {
            'blunder': '#f44336',
            'mistake': '#ff9800',
            'inaccuracy': '#ffc107',
            'missedWin': '#FFD700',
            'best': '#00ff00',
            'brilliant': '#9c27b0',
            'great': '#4CAF50',
            'good': '#2196F3'
        };
        
        const color = classificationColors[analysis.classification] || '#888';
        
        message.innerHTML = `
            <div style="text-transform: uppercase; color: ${color}; font-weight: bold; margin-bottom: 10px;">
                ${analysis.classification}
            </div>
            Bot played: <strong style="color: #ff9800;">${analysis.move}</strong><br>
            <span style="color: #888; font-size: 12px;">${analysis.description}</span>
        `;
        
        modal.style.display = 'flex';
        
        // Remove old listener and add new one
        const okBtn = document.getElementById('botMoveOkBtn');
        const newOkBtn = okBtn.cloneNode(true);
        okBtn.parentNode.replaceChild(newOkBtn, okBtn);
        
        newOkBtn.addEventListener('click', () => {
            modal.style.display = 'none';
        });
    }

    showBlunderReplayDialog(index, analysis) {
        const modal = document.getElementById('blunderReplayModal');
        const message = document.getElementById('blunderReplayMessage');
        
        if (!modal) {
            console.error('blunderReplayModal not found in DOM!');
            return;
        }
        if (!message) {
            console.error('blunderReplayMessage not found in DOM!');
            return;
        }
        
        const classificationColors = {
            'blunder': '#f44336',
            'mistake': '#ff9800',
            'inaccuracy': '#ffc107',
            'missedWin': '#FFD700'
        };
        
        const color = classificationColors[analysis.classification] || '#888';
        
        message.innerHTML = `
            <div style="text-transform: uppercase; color: ${color}; font-weight: bold; margin-bottom: 10px;">
                ${analysis.classification}
            </div>
            You played: <strong style="color: #f44336;">${analysis.move}</strong><br>
            Suggested: <strong style="color: #4CAF50;">${analysis.suggestedMove}</strong>
        `;
        
        modal.style.display = 'flex';
        
        // Store the index for button handlers
        this.pendingReplayIndex = index;
        
        // Remove old listeners
        const newYesBtn = document.getElementById('replayWithSuggestion').cloneNode(true);
        const newNoBtn = document.getElementById('replayWithoutSuggestion').cloneNode(true);
        
        document.getElementById('replayWithSuggestion').parentNode.replaceChild(newYesBtn, document.getElementById('replayWithSuggestion'));
        document.getElementById('replayWithoutSuggestion').parentNode.replaceChild(newNoBtn, document.getElementById('replayWithoutSuggestion'));
        
        // Yes button - replay with suggestion arrow
        newYesBtn.addEventListener('click', () => {
            modal.style.display = 'none';
            this.replayToMove(this.pendingReplayIndex, true);
        });
        
        // No button - just show position
        newNoBtn.addEventListener('click', () => {
            modal.style.display = 'none';
            this.replayToMove(this.pendingReplayIndex, false);
        });
    }

    drawSuggestionArrow(from, to) {
        // Remove any existing arrow
        this.removeSuggestionArrow();
        
        const board = document.getElementById('chessboard');
        const fromSquare = board.querySelector(`[data-square="${from}"]`);
        const toSquare = board.querySelector(`[data-square="${to}"]`);
        
        if (!fromSquare || !toSquare) return;
        
        // Get board wrapper for positioning context
        const boardWrapper = board.closest('.board-wrapper') || board.parentElement;
        
        const fromRect = fromSquare.getBoundingClientRect();
        const toRect = toSquare.getBoundingClientRect();
        const wrapperRect = boardWrapper.getBoundingClientRect();
        
        // Calculate center points relative to wrapper
        const fromX = fromRect.left - wrapperRect.left + fromRect.width / 2;
        const fromY = fromRect.top - wrapperRect.top + fromRect.height / 2;
        const toX = toRect.left - wrapperRect.left + toRect.width / 2;
        const toY = toRect.top - wrapperRect.top + toRect.height / 2;
        
        // Create arrow container
        const arrow = document.createElement('div');
        arrow.id = 'suggestionArrow';
        arrow.style.cssText = `
            position: absolute;
            pointer-events: none;
            z-index: 1000;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
        `;
        
        // Calculate arrow properties
        const dx = toX - fromX;
        const dy = toY - fromY;
        const length = Math.sqrt(dx * dx + dy * dy);
        const angle = Math.atan2(dy, dx) * 180 / Math.PI;
        
        // Create SVG arrow for better rendering
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('width', wrapperRect.width);
        svg.setAttribute('height', wrapperRect.height);
        svg.style.cssText = `
            position: absolute;
            top: 0;
            left: 0;
            pointer-events: none;
        `;
        
        // Create arrow line
        const line = document.createElementNS(svgNS, 'line');
        line.setAttribute('x1', fromX);
        line.setAttribute('y1', fromY);
        line.setAttribute('x2', toX);
        line.setAttribute('y2', toY);
        line.setAttribute('stroke', '#4CAF50');
        line.setAttribute('stroke-width', '6');
        line.setAttribute('stroke-linecap', 'round');
        line.setAttribute('opacity', '0.8');
        
        // Add glow effect
        line.setAttribute('filter', 'drop-shadow(0 0 8px rgba(76, 175, 80, 0.8))');
        
        // Create arrow head
        const headLength = 15;
        const headWidth = 10;
        const endX = toX - (dx / length) * 10; // Stop before edge
        const endY = toY - (dy / length) * 10;
        
        const arrowHead = document.createElementNS(svgNS, 'polygon');
        const angle1 = Math.atan2(dy, dx) + Math.PI / 6;
        const angle2 = Math.atan2(dy, dx) - Math.PI / 6;
        
        const p1x = toX - headLength * Math.cos(angle1);
        const p1y = toY - headLength * Math.sin(angle1);
        const p2x = toX - headLength * Math.cos(angle2);
        const p2y = toY - headLength * Math.sin(angle2);
        
        arrowHead.setAttribute('points', `${toX},${toY} ${p1x},${p1y} ${p2x},${p2y}`);
        arrowHead.setAttribute('fill', '#4CAF50');
        arrowHead.setAttribute('opacity', '0.9');
        arrowHead.setAttribute('filter', 'drop-shadow(0 0 8px rgba(76, 175, 80, 0.8))');
        
        svg.appendChild(line);
        svg.appendChild(arrowHead);
        arrow.appendChild(svg);
        boardWrapper.appendChild(arrow);
        
    }

    removeSuggestionArrow() {
        const existingArrow = document.getElementById('suggestionArrow');
        if (existingArrow) {
            existingArrow.remove();
        }
    }

    parseSuggestedMove(sanMove, fen) {
        // Parse algebraic notation to get from/to squares
        // This is a simplified parser - handles common cases
        try {
            const positionFen = fen || this.chess.fen();
            const tempChess = new Chess(positionFen);
            const moves = tempChess.moves({ verbose: true });
            
            
            // Try to find the move that matches the SAN notation
            for (const move of moves) {
                if (move.san === sanMove) {
                    return { from: move.from, to: move.to };
                }
            }
            
            console.warn('Exact SAN match not found for:', sanMove);
            
            // If exact match not found, try common patterns
            // Handle pawn moves (e4, d5, etc.)
            const pawnMove = sanMove.match(/^([a-h])([1-8])$/);
            if (pawnMove) {
                const file = pawnMove[1];
                const rank = pawnMove[2];
                const to = file + rank;
                // Find which pawn can move there
                for (const move of moves) {
                    if (move.to === to && move.piece === 'p') {
                        return { from: move.from, to: move.to };
                    }
                }
            }
            
            // Handle piece moves (Nf3, Bc4, etc.)
            const pieceMove = sanMove.match(/^([NBRQK])([a-h]?[1-8]?)?x?([a-h][1-8])$/);
            if (pieceMove) {
                const piece = pieceMove[1].toLowerCase();
                const to = pieceMove[3];
                for (const move of moves) {
                    if (move.to === to && move.piece === piece) {
                        return { from: move.from, to: move.to };
                    }
                }
            }
            
            // Handle captures (exd5, Nxf3, etc.)
            const captureMove = sanMove.match(/^([a-h]?)x?([a-h][1-8])$/);
            if (captureMove) {
                const to = captureMove[2];
                for (const move of moves) {
                    if (move.to === to) {
                        return { from: move.from, to: move.to };
                    }
                }
            }
            
            console.warn('Could not parse suggested move:', sanMove);
            return null;
        } catch (error) {
            console.error('Error parsing suggested move:', error);
            return null;
        }
    }

    replayToMove(targetIndex, showSuggestion) {
        // Reset to start position
        this.chess.reset();
        this.renderBoard();
        
        // Use original move history if available (to support multiple replays)
        const moveHistory = this.originalMoveHistory || this.moveHistory;
        
        let currentMove = 0;
        // Stop one move BEFORE the target (so user can play instead)
        const stopBefore = targetIndex;
        
        const replayInterval = setInterval(() => {
            if (currentMove < stopBefore) {
                // Play the next move from history
                const moveData = moveHistory[currentMove];
                
                // Safety check
                if (!moveData || !moveData.fenBefore) {
                    console.error('Move data missing at index', currentMove);
                    clearInterval(replayInterval);
                    return;
                }
                
                const fenBefore = moveData.fenBefore;
                const tempChess = new Chess(fenBefore);
                
                // Get the move that was played
                const moves = tempChess.moves({ verbose: true });
                const movePlayed = moveHistory[currentMove].move;
                
                // Find and play the move
                for (const move of moves) {
                    if (move.san === movePlayed.san) {
                        this.chess.move(move.san);
                        this.renderBoard();
                        break;
                    }
                }
                
                currentMove++;
            } else {
                // Reached the position BEFORE the target move
                clearInterval(replayInterval);
                
                // Use original analysis data if available
                const analyses = this.originalMoveAnalyses || this.moveAnalyses;
                const analysis = analyses[targetIndex];
                const moveNumber = Math.floor(targetIndex / 2) + 1;
                const isWhite = targetIndex % 2 === 0;
                
                // Truncate move history to this point
                this.moveHistory = this.moveHistory.slice(0, targetIndex);
                
                if (showSuggestion && analysis.suggestedMove) {
                    // For blunders/mistakes, show what you should have played
                    // Get username for status message
                    const playerName = (typeof currentUser !== 'undefined' && currentUser && currentUser.email) 
                        ? currentUser.email.split('@')[0] 
                        : 'Your';
                    this.statusDisplay.innerHTML = `
                        <div style="color: #ff9800;">⚠️ ${analysis.classification.toUpperCase()} - ${playerName}'s turn!</div>
                        <div style="font-size: 12px; color: #888; margin-top: 4px;">
                            You previously played: <strong style="color: #f44336;">${analysis.move}</strong>
                        </div>
                        <div style="font-size: 12px; color: #4CAF50; margin-top: 4px;">
                            💡 Suggested: <strong>${analysis.suggestedMove}</strong>
                        </div>
                        <div style="font-size: 11px; color: #888; margin-top: 6px;">
                            Make your move now...
                        </div>
                    `;
                    
                    // Draw arrow showing the suggested move
                    setTimeout(() => {
                        // Get the FEN from the position before the blunder move
                        const positionFen = moveHistory[targetIndex] ? moveHistory[targetIndex].fenBefore : this.chess.fen();
                        const suggestedMove = this.parseSuggestedMove(analysis.suggestedMove, positionFen);
                        if (suggestedMove) {
                            this.drawSuggestionArrow(suggestedMove.from, suggestedMove.to);
                        }
                    }, 100);
                } else {
                    // For good moves, just show what was played
                    const icon = analysis.classification === 'brilliant' ? '✨' :
                                analysis.classification === 'great' ? '👍' :
                                analysis.classification === 'best' ? '⭐' : '✓';
                    
                    this.statusDisplay.innerHTML = `
                        <div style="color: #4CAF50;">${icon} ${analysis.classification.toUpperCase()} - Move ${moveNumber}</div>
                        <div style="font-size: 12px; color: #fff; margin-top: 4px;">
                            Played: <strong>${analysis.move}</strong>
                        </div>
                        <div style="font-size: 11px; color: #888; margin-top: 4px;">
                            ${analysis.description}
                        </div>
                    `;
                }
                
                
                // Enable free play from this position
                this.gameOver = false;
                this.selectedSquare = null;
                this.lastMove = this.moveHistory.length > 0 ? this.moveHistory[this.moveHistory.length - 1].move : null;
                
                // Render board one more time to clear selections
                this.renderBoard();
            }
        }, 500); // 500ms per move for smooth animation
    }


    // ====== ANALYSIS MODE METHODS ======
    
    showAnnotationPopup(moveIndex, symbol, classification) {
        if (!this.analysisMode) {
            return;
        }
        
        // First, navigate to that exact position
        this.navToMove(moveIndex - 1); // Go to position BEFORE the move was made
        
        const popup = document.getElementById('annotationPopup');
        const title = document.getElementById('annotationTitle');
        const message = document.getElementById('annotationMessage');
        const retryBtn = document.getElementById('retryMoveBtn');
        
        // Get move SAN
        const moveData = this.moveHistory[moveIndex];
        const moveSAN = moveData ? moveData.move.san : 'Unknown';
        
        // Set title based on classification
        const titles = {
            'blunder': `?? Blunder on Move ${Math.floor(moveIndex / 2) + 1}`,
            'mistake': `? Mistake on Move ${Math.floor(moveIndex / 2) + 1}`,
            'inaccuracy': `?! Inaccuracy on Move ${Math.floor(moveIndex / 2) + 1}`,
            'okay': `□ Okay Move ${Math.floor(moveIndex / 2) + 1}`,
            'best': `★ Best Move ${Math.floor(moveIndex / 2) + 1}`,
            'critical': `! Critical Move ${Math.floor(moveIndex / 2) + 1}`,
            'forced': `□ Forced Move ${Math.floor(moveIndex / 2) + 1}`,
            'excellent': `! Excellent Move ${Math.floor(moveIndex / 2) + 1}`,
            'brilliant': `!!! Brilliant Move ${Math.floor(moveIndex / 2) + 1}`,
            'missedWin': `Missed Win on Move ${Math.floor(moveIndex / 2) + 1}`
        };
        
        title.textContent = titles[classification] || `${symbol} ${classification} on Move ${Math.floor(moveIndex / 2) + 1}`;
        message.textContent = `Move ${moveSAN} was classified as ${classification}. Would you like to retry from this position?`;
        
        // Always show retry button
        retryBtn.style.display = 'block';
        
        // Change button text to be clearer
        retryBtn.textContent = '🔄 Retry From Here';
        
        popup.style.display = 'flex';
        
        // Store the move index for retry
        this.pendingRetryIndex = moveIndex;
        
    }
    
    navToMove(index) {
        // Allow navigation in any mode, not just analysis
        if (this.moveHistory.length === 0) return;
        if (index < -1 || index >= this.moveHistory.length) return;
        
        // Save current position if entering navigation (first time navigating away)
        if (this.currentMoveIndex === -1 || this.currentMoveIndex === this.moveHistory.length - 1) {
            this._navSavedFen = this.chess.fen();
            this._navOriginalTurn = this.currentTurn;
        }
        
        if (index === -1) {
            // Go to starting position
            this.chess.reset();
        } else {
            // Reset to starting position
            this.chess.reset();
            // Replay moves up to index using the full move object
            for (let i = 0; i <= index; i++) {
                const moveData = this.moveHistory[i];
                // Use the complete move object with from, to, and promotion
                this.chess.move({
                    from: moveData.move.from,
                    to: moveData.move.to,
                    promotion: moveData.move.promotion || 'q'
                });
            }
        }
        
        this.currentMoveIndex = index;
        this.selectedSquare = null;
        this.renderBoard();
        this.updateMoveList();
        this.updateNavButtons();
        
        // Update game review if we have analysis data
        if (this.analysisMode) {
            this.updateGameReview(index);
        }
        
        // Update eval bar for current position
        if (this.stockfish) this.updateWinProbability();
        
        // If navigated away from current position, pause the game state
        if (!this.analysisMode && index < this.moveHistory.length - 1) {
            this.statusDisplay.textContent = 'Reviewing move ' + (index + 1) + '/' + this.moveHistory.length + ' — Click ▶ to return';
        }
    }
    
    updateNavButtons() {
        // Treat -1 as "at latest position" (like chess.com)
        const effectiveIndex = this.currentMoveIndex === -1 ? this.moveHistory.length - 1 : this.currentMoveIndex;
        // Only disable First/Prev at the start. Next/Last stay clickable always (chess.com style).
        const isAtStart = this.moveHistory.length === 0 || effectiveIndex <= 0;
        
        // Update toolbar nav buttons
        const navFirst = document.getElementById('navFirst');
        const navPrev = document.getElementById('navPrev');
        const navNext = document.getElementById('navNext');
        const navLast = document.getElementById('navLast');
        
        if (navFirst) navFirst.disabled = isAtStart;
        if (navPrev) navPrev.disabled = isAtStart;
        // Never disable Next/Last — chess.com keeps them clickable even at the end
        if (navNext) navNext.disabled = false;
        if (navLast) navLast.disabled = false;
        
        // Also update review panel nav buttons
        const navFirstR = document.getElementById('navFirstReview');
        const navPrevR = document.getElementById('navPrevReview');
        const navNextR = document.getElementById('navNextReview');
        const navLastR = document.getElementById('navLastReview');
        
        if (navFirstR) navFirstR.disabled = isAtStart;
        if (navPrevR) navPrevR.disabled = isAtStart;
        if (navNextR) navNextR.disabled = false;
        if (navLastR) navLastR.disabled = false;
    }
    
    toggleAutoPlay() {
        this.isPlaying = !this.isPlaying;
        const navPlay = document.getElementById('navPlay');
        
        if (this.isPlaying) {
            navPlay.textContent = '⏸';
            // Start from beginning if at the end
            if (this.currentMoveIndex >= this.moveHistory.length - 1) {
                this.currentMoveIndex = -1;
            }
            this.autoPlayInterval = setInterval(() => {
                if (this.currentMoveIndex < this.moveHistory.length - 1) {
                    this.navToMove(this.currentMoveIndex + 1);
                } else {
                    this.toggleAutoPlay(); // Stop at the end
                }
            }, 1000);
        } else {
            navPlay.textContent = '▶';
            if (this.autoPlayInterval) {
                clearInterval(this.autoPlayInterval);
                this.autoPlayInterval = null;
            }
        }
    }
    
    drawEvaluationGraph() {
        const canvas = document.getElementById('evalCanvas');
        if (!canvas || this.evaluations.length === 0) return;
        
        const ctx = canvas.getContext('2d');
        const width = canvas.width;
        const height = canvas.height;
        
        // Clear canvas
        ctx.clearRect(0, 0, width, height);
        
        // Draw background
        ctx.fillStyle = '#1a1a2e';
        ctx.fillRect(0, 0, width, height);
        
        // Draw center line
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.3)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, height / 2);
        ctx.lineTo(width, height / 2);
        ctx.stroke();
        
        // Draw evaluation curve with smooth bezier curves
        if (this.evaluations.length > 1) {
            // Create gradient for the line
            const gradient = ctx.createLinearGradient(0, 0, 0, height);
            gradient.addColorStop(0, '#7fc83e');  // Green for positive
            gradient.addColorStop(0.5, '#fff');    // White for neutral
            gradient.addColorStop(1, '#fa412d');   // Red for negative
            
            ctx.strokeStyle = gradient;
            ctx.lineWidth = 3;
            ctx.lineJoin = 'round';
            ctx.lineCap = 'round';
            
            // Calculate points
            const points = [];
            const step = width / (this.evaluations.length - 1);
            
            for (let i = 0; i < this.evaluations.length; i++) {
                const x = i * step;
                // Logarithmic scaling: small eval changes are more visible
                // ±1 pawn (100 CP) = ~50% of graph height, ±10 pawns = ~85%
                const absCp = Math.abs(this.evaluations[i]);
                const sign = this.evaluations[i] >= 0 ? 1 : -1;
                const logScale = Math.log(1 + absCp / 80) / Math.log(1 + 1000 / 80);
                const y = height / 2 - sign * logScale * (height / 2);
                points.push({ x, y, evalCp: this.evaluations[i] });
            }
            
            // Draw filled area that properly bisects at zero line
            // Build two paths: one above zero (green area) and one below (red area)
            const zeroY = height / 2;
            
            // --- Green area (above zero / white advantage) ---
            ctx.beginPath();
            ctx.moveTo(points[0].x, zeroY);
            for (let i = 0; i < points.length; i++) {
                const py = Math.max(zeroY, points[i].y);
                if (i === 0) ctx.lineTo(points[i].x, py);
                else {
                    const cx1 = points[i-1].x + (points[i].x - points[i-1].x) * 0.3;
                    const cx2 = points[i].x - (points[i].x - points[i-1].x) * 0.3;
                    ctx.bezierCurveTo(cx1, Math.max(zeroY, points[i-1].y), cx2, py, points[i].x, py);
                }
            }
            for (let i = points.length - 1; i >= 0; i--) {
                if (i === points.length - 1) ctx.lineTo(points[i].x, zeroY);
            }
            ctx.closePath();
            ctx.fillStyle = 'rgba(127, 200, 62, 0.25)';
            ctx.fill();
            
            // --- Red area (below zero / black advantage) ---
            ctx.beginPath();
            ctx.moveTo(points[0].x, zeroY);
            for (let i = 0; i < points.length; i++) {
                const py = Math.min(zeroY, points[i].y);
                if (i === 0) ctx.lineTo(points[i].x, py);
                else {
                    const cx1 = points[i-1].x + (points[i].x - points[i-1].x) * 0.3;
                    const cx2 = points[i].x - (points[i].x - points[i-1].x) * 0.3;
                    ctx.bezierCurveTo(cx1, Math.min(zeroY, points[i-1].y), cx2, py, points[i].x, py);
                }
            }
            for (let i = points.length - 1; i >= 0; i--) {
                if (i === points.length - 1) ctx.lineTo(points[i].x, zeroY);
            }
            ctx.closePath();
            ctx.fillStyle = 'rgba(250, 65, 45, 0.25)';
            ctx.fill();
            
            // Draw the smooth line on top of the fill
            ctx.beginPath();
            ctx.moveTo(points[0].x, points[0].y);
            for (let i = 1; i < points.length; i++) {
                const px = points[i-1].x + (points[i].x - points[i-1].x) * 0.3;
                const py = points[i-1].y;
                const cx = points[i].x - (points[i].x - points[i-1].x) * 0.3;
                const cy = points[i].y;
                ctx.bezierCurveTo(px, py, cx, cy, points[i].x, points[i].y);
            }
            const lineGradient = ctx.createLinearGradient(0, 0, 0, height);
            lineGradient.addColorStop(0, '#7fc83e');
            lineGradient.addColorStop(0.5, '#fff');
            lineGradient.addColorStop(1, '#fa412d');
            ctx.strokeStyle = lineGradient;
            ctx.lineWidth = 3;
            ctx.lineJoin = 'round';
            ctx.lineCap = 'round';
            ctx.stroke();
            
            // Draw dots at each evaluation point
            for (let i = 0; i < points.length; i++) {
                const x = points[i].x;
                const y = points[i].y;
                
                // Color based on annotation
                let color = '#fff';
                if (this.annotations[i]) {
                    if (this.annotations[i].includes('blunder')) color = '#fa412d';
                    else if (this.annotations[i].includes('mistake')) color = '#e58f2e';
                    else if (this.annotations[i].includes('inaccuracy')) color = '#f7c631';
                    else if (this.annotations[i].includes('good') || this.annotations[i].includes('best')) color = '#7fc83e';
                }
                
                ctx.fillStyle = color;
                ctx.beginPath();
                ctx.arc(x, y, 4, 0, Math.PI * 2);
                ctx.fill();
                
                // Add white border
                ctx.strokeStyle = '#fff';
                ctx.lineWidth = 1.5;
                ctx.stroke();
            }
        }
    }
    
    getAnnotationSymbol(annotation) {
        const symbols = {
            'brilliant': { symbol: '!!', class: 'annotation-brilliant' },
            'critical': { symbol: '!', class: 'annotation-critical' },
            'best': { symbol: '★', class: 'annotation-best' },
            'excellent': { symbol: '!', class: 'annotation-excellent' },
            'okay': { symbol: '□', class: 'annotation-okay' },
            'inaccuracy': { symbol: '?!', class: 'annotation-inaccuracy' },
            'mistake': { symbol: '?', class: 'annotation-mistake' },
            'blunder': { symbol: '??', class: 'annotation-blunder' },
            'book': { symbol: '📖', class: 'annotation-book' },
            'forced': { symbol: '□', class: 'annotation-forced' },
            'great': { symbol: '!', class: 'annotation-great' },
            'good': { symbol: '□', class: 'annotation-good' },
            'missedWin': { symbol: '🎯', class: 'annotation-missedWin' }
        };
        return symbols[annotation] || null;
    }
    
    // Admin function: Instant win
    instantWin() {
        if (!isAdmin) {
            alert('Admin privileges required!');
            return;
        }
        
        // Force checkmate - move king to a position where it's checkmated
        // Simple approach: just declare the game over with player winning
        this.gameOver = true;
        
        // Detect checkmate pattern if possible
        const matePattern = this.detectCheckmatePattern();
        
        // Show game over modal with normal victory message
        const modal = document.getElementById('gameOverModal');
        const title = document.getElementById('gameOverTitle');
        const message = document.getElementById('gameOverMessage');
        
        let botDisplayName;
        if (this.gameMode === 'practice') {
            botDisplayName = 'The engine';
        } else {
            botDisplayName = this.getBotDisplayName();
        }
        
        title.textContent = '🎉 Victory!';
        
        if (matePattern) {
            message.innerHTML = `You checkmated ${botDisplayName}! Incredible game!<br><br><strong>Checkmate Pattern: ${matePattern}</strong>`;
        } else {
            message.innerHTML = `You checkmated ${botDisplayName}! Incredible game!`;
        }
        
        modal.style.display = 'flex';
        
        // Trigger confetti for celebration
        this.triggerConfetti();
        
        // Stop timer if running
        if (this.timerInterval) {
            clearInterval(this.timerInterval);
        }
        
    }
    
    // Convert ELO rating to Stockfish Skill Level (0-20)
    getSkillLevel(elo) {
        let skillLevel;
        if (elo <= 800) {
            skillLevel = Math.floor((elo - 400) / 200);
        } else if (elo <= 1200) {
            skillLevel = 3 + Math.floor((elo - 800) / 133);
        } else if (elo <= 1600) {
            skillLevel = 7 + Math.floor((elo - 1200) / 133);
        } else if (elo <= 2000) {
            skillLevel = 11 + Math.floor((elo - 1600) / 133);
        } else {
            skillLevel = 15 + Math.floor((elo - 2000) / 160);
        }
        return Math.max(0, Math.min(20, skillLevel));
    }
    
    // Generate a pre-determined blunder schedule for the bot.
    // Chess.com bots don't blunder randomly each move — they play accurately
    // at a set interval and then make a mandatory mistake to "rebalance."
    // Returns a Set of bot-move numbers where blunders must occur.
    _generateBlunderSchedule(elo) {
        const schedule = new Set();
        const estimatedGameLength = 50; // assume max 50 bot moves per game
        
        // Blunder interval: how many bot moves between forced mistakes.
        // Lower ELO = more frequent blunders.
        // Ratings are inflated ~200-500 pts vs human strength per community analysis.
        let interval;
        if (elo <= 400)      interval = 3;   // ~30% blunder rate — beginner
        else if (elo <= 600) interval = 4;   // ~25% — novice
        else if (elo <= 800) interval = 5;   // ~20%
        else if (elo <= 1000) interval = 7;  // ~14%
        else if (elo <= 1200) interval = 10; // ~10% — intermediate
        else if (elo <= 1500) interval = 16; // ~6% — ~2 blunders per game
        else if (elo <= 2000) interval = 30; // ~3% — ~1 blunder per game
        else                  interval = 999; // never — expert+
        
        let nextBlunder = interval;
        while (nextBlunder < estimatedGameLength) {
            schedule.add(nextBlunder);
            // Add random jitter (±25% of interval) so blunders aren't predictable
            const jitter = Math.floor(interval * 0.25 * (Math.random() * 2 - 1));
            nextBlunder += interval + jitter;
            if (nextBlunder <= 0) nextBlunder = interval; // safety
        }
        
        return schedule;
    }
    
    // Make a deliberate blunder move. Different mistake types per ELO range
    // to match how Chess.com bots actually play:
    //   Low ELO (≤1000):   Random legal move — hangs pieces, misses tactics
    //   Mid ELO (1000–1600): Random non-best — positional inaccuracy
    //   High ELO (1600+):   No blunders (handled by reduced depth only)
    _makeBlunderMove(bestMoveUCI) {
        const moves = this.chess.moves({ verbose: true });
        if (moves.length <= 1) return bestMoveUCI; // forced move
        
        const pieceValues = { q: 9, r: 5, b: 3, n: 3, p: 1, k: 0 };
        const effectiveElo = this.gameMode === 'practice' ? this.engineElo : 
            (this.selectedBot === 'mrstong' ? 1400 : (this.selectedBot === 'mrleung' ? 200 : 2000));
        
        let candidateMoves = moves.filter(m => {
            const uci = m.from + m.to + (m.promotion || '');
            return uci !== bestMoveUCI;
        });
        
        // For mid+ ELO (>=1000), filter out obvious material-losing blunders:
        // trades where we lose more, or sacrifices with no compensation
        if (effectiveElo >= 1000 && candidateMoves.length > 1) {
            const safeMoves = candidateMoves.filter(m => {
                // Check if this is a capture that results in net material loss
                if (m.captured) {
                    const capturerPiece = this.chess.get(m.from);
                    const capturedPiece = this.chess.get(m.to);
                    if (capturerPiece && capturedPiece) {
                        const capturerValue = pieceValues[capturerPiece.type] || 0;
                        const capturedValue = pieceValues[capturedPiece.type] || 0;
                        
                        // Simulate the move and check if opponent can recapture the capturer
                        const fenBefore = this.chess.fen();
                        try {
                            const tempChess = new Chess(fenBefore);
                            tempChess.move({ from: m.from, to: m.to, promotion: 'q' });
                            const opponentCaptures = tempChess.moves({ verbose: true })
                                .filter(om => om.to === m.to && om.captured);
                            
                            // If opponent can recapture and we lose more material than we gain
                            if (opponentCaptures.length > 0) {
                                // We capture something but get recaptured
                                // Net: gain capturedValue, lose capturerValue
                                if (capturedValue <= capturerValue) {
                                    return false; // Losing trade — filter out
                                }
                            }
                            // If capturer is undefended and can be captured after the move,
                            // this is a hanging-piece blunder
                            if (capturerValue > capturedValue && opponentCaptures.length > 0) {
                                return false; // Trading down — filter out
                            }
                        } catch (e) {
                            // If we can't simulate, allow the move
                        }
                    }
                }
                
                // Check for moves that hang the moving piece (move to an attacked square)
                const fenBefore = this.chess.fen();
                try {
                    const tempChess = new Chess(fenBefore);
                    const moverPiece = tempChess.get(m.from);
                    tempChess.move({ from: m.from, to: m.to, promotion: 'q' });
                    const opponentCapturesAtTo = tempChess.moves({ verbose: true })
                        .filter(om => om.to === m.to && om.captured);
                    if (opponentCapturesAtTo.length > 0 && moverPiece) {
                        const moverValue = pieceValues[moverPiece.type] || 0;
                        for (const oc of opponentCapturesAtTo) {
                            const oppPiece = tempChess.get(oc.from);
                            if (oppPiece) {
                                const oppValue = pieceValues[oppPiece.type] || 0;
                                if (oppValue <= moverValue) {
                                    return false; // Moving to a square where it can be captured for free or equal
                                }
                            }
                        }
                    }
                } catch (e) { /* allow if can't simulate */ }
                
                return true; // Safe move
            });
            
            if (safeMoves.length > 0) {
                candidateMoves = safeMoves;
            }
            // If all non-best moves are filtered out, fall back to all non-best moves
        }
        
        if (candidateMoves.length === 0) return bestMoveUCI;
        
        // Pick a random non-best move.
        // This creates realistic mistakes: from hanging pieces to subtle inaccuracies
        // depending on how strong the best move actually was.
        const pick = candidateMoves[Math.floor(Math.random() * candidateMoves.length)];
        return pick.from + pick.to + (pick.promotion || '');
    }
    
    resetGame() {
        // Stop and reset timer
        this.stopTimer();
        this.currentTurn = null;
        
        // Save practice mode settings before reset
        const wasPracticeMode = this.gameMode === 'practice';
        const savedEngineElo = this.engineElo;
        
        // Don't reset timerMode to null - keep it if it was set
        // Only reset timer values if starting fresh
        if (!this.timerMode) {
            this.playerTime = 0;
            this.botTime = 0;
        }
        
        this.updateTimerDisplay();
        
        // Reset bot selection (but not in practice mode)
        if (!wasPracticeMode) {
            this.selectedBot = null;
        }
        
        this.chess.reset();
        this.selectedSquare = null;
        this.gameOver = false;
        this.moveAnalyses = [];
        this.moveHistory = [];
        this.lastMove = null;
        this.gameStarted = false;
        this.boardFlipped = false;
        this.pendingPromotion = null;
        
        // Remove any suggestion arrow
        this.removeSuggestionArrow();
        
        // Soft-reset engines: keep processes alive (avoids 10–30s WASM/weights reload
        // and the null-engine race that soft-locked bot games). Just stop any search
        // and clear hash so the new game starts clean.
        for (const key of ['stockfish', 'recklessEngine', 'lczero', 'analysisEngine']) {
            const eng = this[key];
            if (eng && eng.postMessage) {
                try { eng.postMessage('stop'); eng.postMessage('ucinewgame'); } catch (_) {}
            }
        }
        this.analyzer = null; // ChessAnalyzer caches per-game state
        // Only cold-boot engines if they were never initialized
        if (!this.stockfish && !this.recklessEngine) {
            this._initEngineAsync();
        }
        
        // Clear imported game state
        this._isImportedGame = false;
        this._importedGame = null;
        this._chesscomGames = null;
        this._selectedChesscomGameIdx = undefined;
        
        // Disable analysis mode
        this.analysisMode = false;
        this.currentMoveIndex = -1;
        this.evaluations = [];
        this.annotations = [];
        this.isPlaying = false;
        if (this.autoPlayInterval) {
            clearInterval(this.autoPlayInterval);
        }
        
        // Hide evaluation graph and navigation
        const evalGraph = document.getElementById('evalGraph');
        const navControls = document.getElementById('navControls');
        const gameReviewPanel = document.getElementById('gameReviewPanel');
        const analysisStatus = document.getElementById('analysisStatus');
        const moveTitle = document.getElementById('moveHistoryTitle');
        if (evalGraph) evalGraph.style.display = 'none';
        if (navControls) navControls.style.display = 'none';
        if (gameReviewPanel) gameReviewPanel.style.display = 'none';
        if (analysisStatus) analysisStatus.style.display = 'none';
        if (moveTitle) moveTitle.textContent = 'Moves';
        
        this.renderBoard();
        this.updateMoveList();
        this.updateStatus();
        
        const gameOverModal = document.getElementById('gameOverModal');
        const analyzeBtn = document.getElementById('analyzeBtn');
        if (gameOverModal) gameOverModal.style.display = 'none';
        if (analyzeBtn) analyzeBtn.title = 'Analyze Game';
        
        // Reset undo button — enabled (undoMove handles empty history gracefully)
        const undoBtn = document.getElementById('undoBtn');
        if (undoBtn) {
            undoBtn.disabled = false;
            undoBtn.style.opacity = '1';
            undoBtn.style.cursor = 'pointer';
        }
        
        // Reset bot display to default
        const botAvatar = document.getElementById('botAvatar');
        const botName = document.getElementById('botName');
        const botRating = document.getElementById('botRating');
        const chatBotName = document.getElementById('chatBotName');
        const botChatSection = document.getElementById('botChatSection');
        
        if (botAvatar) botAvatar.textContent = '🤖';
        if (botName) botName.textContent = 'THE ONE ABOVE ALL';
        if (botRating) botRating.textContent = 'Rating: ∞';
        if (chatBotName) chatBotName.textContent = '🤖 THE ONE ABOVE ALL';
        if (botChatSection) botChatSection.style.display = 'block';
        
        // Reset sidebar dropdowns
        document.getElementById('sidebarTimeSelect').value = '';
        document.getElementById('sidebarColorSelect').value = '';
        document.getElementById('sidebarStartGameBtn').disabled = true;
        document.getElementById('sidebarStartGameBtn').style.opacity = '0.5';
        
        // Close rating modal and reset data
        document.getElementById('ratingModal').style.display = 'none';
        this.ratingData = {
            moveCount: 0,
            totalCentipawnLoss: 0,
            blunders: 0,
            mistakes: 0,
            inaccuracies: 0,
            bestMoves: 0,
            goodMoves: 0,
            brilliantMoves: 0
        };
        
        // Restore practice mode settings if it was practice mode
        if (wasPracticeMode) {
            this.gameMode = 'practice';
            this.engineElo = savedEngineElo;
            
            // Initialize interval-based blunder schedule for realistic Chess.com-style bot play
            this._botMoveCount = 0;
            this._blunderSchedule = this._generateBlunderSchedule(savedEngineElo);
            
            // Reconfigure Stockfish for practice mode
            if (this.stockfish && savedEngineElo) {
                const skillLevel = this.getSkillLevel(savedEngineElo);
                this.stockfish.postMessage(`setoption name Skill Level value ${skillLevel}`);
            }
        }
    }
}

// Make chessGame globally accessible for onclick handlers
let chessGame;

// ====== FIREBASE AUTHENTICATION ======
const firebaseConfig = {
    apiKey: "AIzaSyDWgh_RSlMtAbITn3EX0kwnKllHDprDsBo",
    authDomain: "chess-for-school.firebaseapp.com",
    databaseURL: "https://chess-for-school-default-rtdb.firebaseio.com",
    projectId: "chess-for-school",
    storageBucket: "chess-for-school.firebasestorage.app",
    messagingSenderId: "821345306269",
    appId: "1:821345306269:web:df4a603f5bb6e3effeb674",
    measurementId: "G-BY1BPQK9LQ"
};

// Initialize Firebase (replace config with your actual Firebase project)
let auth, db;
try {
    console.log('🔑 Firebase init - firebase global exists:', typeof firebase !== 'undefined');
    if (typeof firebase === 'undefined') {
        console.error('❌ Firebase SDK not loaded! Check CDN script URLs in index.html');
        auth = null;
        db = null;
    } else {
        firebase.initializeApp(firebaseConfig);
        auth = firebase.auth();
        // Use Realtime Database instead of Firestore
        db = firebase.database();
        console.log('🔑 Firebase initialized successfully, auth:', !!auth);
    }
} catch (error) {
    console.error('Firebase initialization error:', error);
    auth = null;
    db = null;
}

// Auth state observer
let currentUser = null;
let isAdmin = false;
if (auth) {
    auth.onAuthStateChanged((user) => {
        if (user) {
            currentUser = user;
            // Check if user is admin
            isAdmin = user.email === 'zaptin507@gmail.com';
            
            // Set display name for admin (The One Above All) or use stored name
            if (isAdmin && !safeStorage.get('displayName')) {
                safeStorage.set('displayName', 'The One Above All');
            }
            const displayName = safeStorage.get('displayName') || (user.email ? user.email.split('@')[0] : null) || 'Player';
            // Show user profile (both sidebar and main)
            const userProfile = document.getElementById('userProfile');
            const sidebarUserProfile = document.getElementById('sidebarUserProfile');
            const userDisplayName = document.getElementById('userDisplayName');
            const sidebarUserDisplayName = document.getElementById('sidebarUserDisplayName');
            const sidebarToggle = document.getElementById('sidebarToggle');
            const adminToggleBtn = document.getElementById('adminToggleBtn');if (userProfile) userProfile.style.display = 'flex';
            if (sidebarUserProfile) {
                sidebarUserProfile.style.display = 'flex';
                // Restore saved profile picture to sidebar avatar on page load
                const savedPic = safeStorage.get('profilePicture', '');
                if (savedPic && window.chessGame) {
                    window.chessGame.updateSidebarProfilePic(savedPic);
                }
            }
            if (sidebarToggle) sidebarToggle.style.display = 'block';
            if (userDisplayName) userDisplayName.textContent = displayName + (isAdmin ? ' 👑' : '');
            if (sidebarUserDisplayName) {
                sidebarUserDisplayName.textContent = displayName + (isAdmin ? ' 👑' : '');
            }
            
            // Load user's saved preferences on login
            if (window.chessGame) {
                window.chessGame.loadPreferences();
                // Clean up any waiting games this user left behind
                window.chessGame._cleanupStaleGames();
                // Friends: presence + live request/challenge listeners
                window.chessGame.setupFriendsPresence();
            }
            
            // Show admin button only for admins
            if (adminToggleBtn) {
                adminToggleBtn.style.display = isAdmin ? 'flex' : 'none';
            }
            
            // Update player name in game UI
            const playerName = document.getElementById('playerName');
            if (playerName) playerName.textContent = displayName;
            
            // Update sidebar ELO/Rating
            const sidebarELO = document.getElementById('sidebarELO');
            if (sidebarELO) {
                const userELO = safeStorage.getInt('userELO', 0);
                if (userELO > 0) {
                    sidebarELO.textContent = `Rating: ${userELO}`;
                } else {
                    sidebarELO.textContent = 'Rating: Unrated';
                }
            }
            
            // Populate home screen stats (ELO, wins, losses, profile pic, display name)
            if (typeof window.updateHomeStats === 'function') {
                window.updateHomeStats();
            }
            
            // Make sidebar profile clickable → opens Chess.com-style stats modal
            // (bind ONCE — onAuthStateChanged fires on every login/logout/token refresh,
            //  re-binding here stacked duplicate listeners that fired the modal N times)
            const sidebarProfileClickable = document.getElementById('sidebarUserProfile');
            if (sidebarProfileClickable && !sidebarProfileClickable._statsBound) {
                sidebarProfileClickable._statsBound = true;
                sidebarProfileClickable.addEventListener('click', (e) => {
                    // Don't trigger if user clicked one of the action buttons
                    const excludedButtons = ['#sidebarFriendsBtn', '#sidebarMailBtn', '#sidebarNotifBtn', '#sidebarSettingsBtn'];
                    const clickedExcluded = excludedButtons.some(sel => e.target.closest(sel));
                    if (!clickedExcluded) {
                        if (window.chessGame && typeof window.chessGame.showProfileStats === 'function') {
                            window.chessGame.showProfileStats();
                        } else {
                            console.error('❌ DEBUG: window.chessGame.showProfileStats not available!', {
                                chessGame: !!window.chessGame,
                                showProfileStats: typeof (window.chessGame || {}).showProfileStats
                            });
                        }
                    }
                });
            } else {
                console.error('❌ DEBUG: sidebarUserProfile element NOT found in DOM!');
            }
            
            // Close profile dropdown when clicking outside (bind once, not per auth change)
            if (!window._profileDropdownDocBound) {
                window._profileDropdownDocBound = true;
                document.addEventListener('click', (e) => {
                    const dropdown = document.getElementById('profileDropdown');
                    const profile = document.getElementById('sidebarUserProfile');
                    const settingsBtn = document.getElementById('sidebarSettingsBtn');
                    if (dropdown && profile && settingsBtn &&
                        !dropdown.contains(e.target) &&
                        !settingsBtn.contains(e.target)) {
                        closeProfileDropdown();
                    }
                });
            }
            
            // Show tutorial for first-time users
            const tutorialCompleted = safeStorage.get('chessTutorialCompleted');
            if (!tutorialCompleted) {
                // Show tutorial after a short delay
                setTimeout(() => {
                    showTutorial();
                }, 1000);
            }
            
            // Show admin panel if admin (DON'T show automatically - user must click button)
            if (isAdmin) {
                // Don't auto-show admin panel
                // showAdminPanel();
            }
        } else {
            currentUser = null;
            isAdmin = false;
            const userProfile = document.getElementById('userProfile');
            const sidebarUserProfile = document.getElementById('sidebarUserProfile');
            const sidebarToggle = document.getElementById('sidebarToggle');
            if (userProfile) userProfile.style.display = 'none';
            // Hide profile section — no "Guest" label, just remove profile functions
            if (sidebarUserProfile) sidebarUserProfile.style.display = 'none';
            if (sidebarToggle) sidebarToggle.style.display = 'none';
            hideAdminPanel();
        }
    });
} else {
    console.error('❌ DEBUG: Firebase auth is NOT initialized — profile click handler will NOT be attached');
}


// Board & Piece Preference Methods
ChessGame.prototype.loadPreferences = function() {
    // Load board theme
    const boardTheme = safeStorage.get('boardTheme', 'green');
    this.applyBoardTheme(boardTheme);
    
    // Load piece style with migration for old names
    let pieceStyle = safeStorage.get('pieceStyle', 'cburnett');
    if (pieceStyle === 'animated') {
        pieceStyle = 'shadow';
        safeStorage.set('pieceStyle', 'shadow');
    }
    this.applyPieceStyle(pieceStyle);
};

ChessGame.prototype.applyBoardTheme = function(theme) {
    const lightSquares = document.querySelectorAll('.square.light');
    const darkSquares = document.querySelectorAll('.square.dark');
    
    const themes = {
        green: { light: '#e8f0d5', dark: '#769656' },
        blue: { light: '#dee3ec', dark: '#8ca2ad' },
        brown: { light: '#f0d9b5', dark: '#b58863' },
        gray: { light: '#e8e8e8', dark: '#888888' },
        classic: { light: '#f0d9b5', dark: '#b58863' },
        dark: { light: '#777', dark: '#444' },
        purple: { light: '#e8d0f0', dark: '#6c3483' },
        red: { light: '#ffcccc', dark: '#8b0000' }
    };
    
    // Expose globally for other modules (openings.js, etc.)
    window.boardThemes = themes;
    
    const colors = themes[theme] || themes.green;
    
    lightSquares.forEach(sq => {
        sq.style.backgroundColor = colors.light;
    });
    
    darkSquares.forEach(sq => {
        sq.style.backgroundColor = colors.dark;
    });
    
};

ChessGame.prototype.applyPieceStyle = function(style) {
    // Save current style for re-application after re-renders
    this.currentPieceStyle = style;
    
    // Migrate old style names
    if (style === 'animated') {
        style = 'shadow';
    }
    
    // Persist to storage so style survives game restarts (skips re-save during re-renders)
    const currentSaved = safeStorage.get('pieceStyle', 'cburnett');
    if (currentSaved !== style) {
        safeStorage.set('pieceStyle', style);
    }
    
    const pieces = document.querySelectorAll('.piece');
    
    // Remove all style classes first, then add the active one
    pieces.forEach((pieceEl) => {
        pieceEl.classList.remove('piece-classic', 'piece-neo', 'piece-shadow', 'piece-dark');
        pieceEl.style.removeProperty('--glow-color');
    });
    
    // Map style names to CSS class
    const styleClass = style === 'cburnett' ? 'piece-classic' :
                       style === 'neo' ? 'piece-neo' :
                       style === 'shadow' ? 'piece-shadow' :
                       style === 'dark' ? 'piece-dark' : null;
    
    pieces.forEach((pieceEl) => {
        const pieceKey = pieceEl.dataset.piece;
        if (!pieceKey) return;
        
        if (style === 'unicode') {
            const unicodePieces = {
                'wK': '♔', 'wQ': '♕', 'wR': '♖', 'wB': '♗', 'wN': '♘', 'wP': '♙',
                'bK': '♚', 'bQ': '♛', 'bR': '♜', 'bB': '♝', 'bN': '♞', 'bP': '♟'
            };
            pieceEl.innerHTML = `<span style="font-size: 40px; line-height: 1; color: ${pieceKey.startsWith('w') ? '#fff' : '#000'}; text-shadow: ${pieceKey.startsWith('w') ? '0 0 3px #000' : '0 0 3px #fff'};">${unicodePieces[pieceKey] || '?'}</span>`;
            return;
        }
        
        const svgCode = this.pieceSVG ? this.pieceSVG[pieceKey] : null;
        if (!svgCode) return;
        
        let modified = svgCode;
        
        if (style === 'neo') {
            // === NEO: Modern Minimal ===
            // Thinner strokes for cleaner look
            modified = modified.replace(/stroke-width="1\.5"/g, 'stroke-width="0.9"');
            modified = modified.replace(/stroke-width="1\.2"/g, 'stroke-width="0.65"');
            modified = modified.replace(/stroke-width="1\.3"/g, 'stroke-width="0.75"');
            // White pieces: warm ivory with golden-brown stroke
            if (pieceKey.startsWith('w')) {
                modified = modified.replace(/fill="#fff"/g, 'fill="#faf0dc"');
                modified = modified.replace(/stroke="#000"/g, 'stroke="#8b7355"');
            } else {
                // Black pieces: rich charcoal with warm gray stroke
                modified = modified.replace(/fill="#000"/g, 'fill="#1a1a1e"');
                modified = modified.replace(/stroke="#000"/g, 'stroke="#666"');
                modified = modified.replace(/stroke="#ececec"/g, 'stroke="#999"');
            }
        } else if (style === 'shadow') {
            // === SHADOW: Extreme 3D Depth ===
            // Keep original strokes, enhance fills for depth
            if (pieceKey.startsWith('w')) {
                modified = modified.replace(/fill="#fff"/g, 'fill="#faf0dc"');
                modified = modified.replace(/stroke="#000"/g, 'stroke="#5c4a30"');
            } else {
                modified = modified.replace(/fill="#000"/g, 'fill="#080808"');
                modified = modified.replace(/stroke="#000"/g, 'stroke="#333"');
                modified = modified.replace(/stroke="#ececec"/g, 'stroke="#666"');
            }
        } else if (style === 'dark') {
            // === DARK: Sinful — demonic, anime-inspired ===
            if (pieceKey.startsWith('w')) {
                // White pieces: ghostly pale with blood-red stroke
                modified = modified.replace(/fill="#fff"/g, 'fill="#eae4dc"');
                modified = modified.replace(/stroke="#000"/g, 'stroke="#6b1010"');
                pieceEl.style.setProperty('--glow-color', 'rgba(139, 0, 0, 0.5)');
            } else {
                // Black pieces: void black with crimson inner fire
                modified = modified.replace(/fill="#000"/g, 'fill="#030303"');
                modified = modified.replace(/stroke="#000"/g, 'stroke="#8b0000"');
                modified = modified.replace(/stroke="#ececec"/g, 'stroke="#dd2222"');
                pieceEl.style.setProperty('--glow-color', 'rgba(180, 0, 0, 0.5)');
            }
        }
        // Classic style: just use original SVG (no modifications)
        
        pieceEl.innerHTML = modified;
        
        // Apply the CSS class for the style's filter/animation
        if (styleClass) {
            pieceEl.classList.add(styleClass);
        }
    });
    
    // Update profile page piece style buttons if visible
    const profileStyles = ['cburnett', 'neo', 'shadow', 'dark', 'unicode'];
    profileStyles.forEach(s => {
        const btn = document.getElementById('profile' + s.charAt(0).toUpperCase() + s.slice(1) + 'Btn');
        if (btn) {
            if (s === style) {
                btn.style.background = 'rgba(118,150,86,0.2)';
                btn.style.borderColor = '#769656';
                btn.style.color = '#fff';
            } else {
                btn.style.background = 'rgba(255,255,255,0.06)';
                btn.style.borderColor = 'rgba(255,255,255,0.12)';
                btn.style.color = 'rgba(255,255,255,0.5)';
            }
        }
    });
    
};

// Show chess.com-style profile page (full-page)
ChessGame.prototype.showProfileStats = function() {
    const currentELO = safeStorage.getInt('userELO', 0);
    const displayName = safeStorage.get('displayName', 'Player');
    const gamesPlayed = safeStorage.getInt('gamesPlayed', 0);
    const wins = safeStorage.getInt('wins', 0);
    const losses = safeStorage.getInt('losses', 0);
    const draws = safeStorage.getInt('draws', 0);
    const winRate = gamesPlayed > 0 ? Math.round((wins / gamesPlayed) * 100) : 0;
    const userStatus = safeStorage.get('userStatus', '');
    const joinDate = safeStorage.get('joinDate', 'Mar 7, 2026');
    const friendsCount = safeStorage.getInt('friendsCount', 0);
    const viewsCount = safeStorage.getInt('viewsCount', 0);
    const streak = safeStorage.getInt('dailyStreak', 0);
    const puzzleRating = safeStorage.getInt('puzzleRating', 0);
    
    // Load saved profile picture
    const savedPic = safeStorage.get('profilePicture', '');
    const avatarImg = document.getElementById('profileAvatarImg');
    if (avatarImg) {
        if (savedPic) {
            avatarImg.src = savedPic;
        } else {
            // Default checkered avatar
            avatarImg.src = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="50" height="50" fill="%234a7ed4"/><rect x="50" width="50" height="50" fill="%23f0f0f0"/><rect y="50" width="50" height="50" fill="%23f0f0f0"/><rect x="50" y="50" width="50" height="50" fill="%234a7ed4"/><text x="50" y="62" text-anchor="middle" fill="white" font-size="42" font-family="sans-serif">♟</text></svg>');
        }
    }
    
    // Populate header fields
    const nameEl = document.getElementById('profileStatsName');
    const joinDateEl = document.getElementById('profileJoinDate');
    const friendsCountEl = document.getElementById('profileFriendsCount');
    const viewsCountEl = document.getElementById('profileViewsCount');
    const statusDisplay = document.getElementById('profileStatusDisplay');
    const statusInput = document.getElementById('profileStatusInput');
    const rapidRatingEl = document.getElementById('profileRapidRating');
    const puzzleRatingEl = document.getElementById('profilePuzzleRating');
    const streakEl = document.getElementById('profileStreak');
    
    if (nameEl) nameEl.textContent = displayName;
    if (joinDateEl) joinDateEl.textContent = joinDate;
    if (friendsCountEl) friendsCountEl.textContent = friendsCount;
    if (viewsCountEl) viewsCountEl.textContent = viewsCount;
    if (statusDisplay) statusDisplay.textContent = userStatus || 'Enter a status here';
    if (statusInput) statusInput.value = userStatus;
    if (rapidRatingEl) rapidRatingEl.textContent = currentELO || '—';
    if (puzzleRatingEl) puzzleRatingEl.textContent = puzzleRating || '—';
    if (streakEl) streakEl.textContent = streak;
    
    // Rating trend arrows
    const rapidTrend = document.getElementById('profileRapidTrend');
    const prevELO = safeStorage.getInt('prevELO', 0);
    if (rapidTrend && prevELO && currentELO) {
        const diff = currentELO - prevELO;
        rapidTrend.textContent = diff >= 0 ? '↑' + diff : '↓' + Math.abs(diff);
        rapidTrend.style.color = diff >= 0 ? '#4CAF50' : '#f44336';
    }
    const puzzleTrend = document.getElementById('profilePuzzleTrend');
    const prevPuzzle = safeStorage.getInt('prevPuzzleRating', 0);
    if (puzzleTrend && prevPuzzle && puzzleRating) {
        const pDiff = puzzleRating - prevPuzzle;
        puzzleTrend.textContent = pDiff >= 0 ? '↑' + pDiff : '↓' + Math.abs(pDiff);
        puzzleTrend.style.color = pDiff >= 0 ? '#4CAF50' : '#f44336';
    }
    
    // Populate stats
    const gamesEl = document.getElementById('profileStatsGames');
    const wrEl = document.getElementById('profileStatsWinRate');
    const winsEl = document.getElementById('profileStatsWins');
    const lossesEl = document.getElementById('profileStatsLosses');
    const drawsEl = document.getElementById('profileStatsDraws');
    
    if (gamesEl) gamesEl.textContent = gamesPlayed;
    if (wrEl) wrEl.textContent = `${winRate}%`;
    if (winsEl) winsEl.textContent = wins;
    if (lossesEl) lossesEl.textContent = losses;
    if (drawsEl) drawsEl.textContent = draws;
    
    // Build game history
    this.buildProfileGameHistory();
    
    // Update piece style button states (all 5 styles)
    let currentPieceStyle = safeStorage.get('pieceStyle', 'cburnett');
    if (currentPieceStyle === 'animated') {
        currentPieceStyle = 'shadow';
        safeStorage.set('pieceStyle', 'shadow');
    }
    ['cburnett', 'neo', 'shadow', 'dark', 'unicode'].forEach(s => {
        const btn = document.getElementById('profile' + s.charAt(0).toUpperCase() + s.slice(1) + 'Btn');
        if (btn) {
            if (s === currentPieceStyle) {
                btn.style.background = 'rgba(118,150,86,0.2)';
                btn.style.borderColor = '#769656';
                btn.style.color = '#fff';
            } else {
                btn.style.background = 'rgba(255,255,255,0.06)';
                btn.style.borderColor = 'rgba(255,255,255,0.12)';
                btn.style.color = 'rgba(255,255,255,0.5)';
            }
        }
    });
    
// Highlight current board theme button
const currentTheme = safeStorage.get('boardTheme', 'green');
document.querySelectorAll('[data-theme]').forEach(btn => {
    if (btn.getAttribute('data-theme') === currentTheme) {
        btn.style.border = '2px solid #fff';
        btn.style.boxShadow = '0 0 8px rgba(255,255,255,0.3)';
    } else {
        btn.style.border = '2px solid rgba(255,255,255,0.2)';
        btn.style.boxShadow = 'none';
    }
});
    
    // Show profile page (full-page, not a popup)
    // Hide board area and chess sidebar
    const container = document.querySelector('.container');
    const chessSidebar = document.getElementById('chessSidebar');
    if (container) container.style.display = 'none';
    if (chessSidebar) chessSidebar.style.display = 'none';
    
    // On mobile, profile takes full width; on desktop, starts after sidebar
    const isMobile = window.innerWidth <= 768;
    const profilePage = document.getElementById('profileStatsModal');
    if (profilePage) {
        profilePage.style.left = isMobile ? '0' : '180px';
    }
    
    // Show full-page profile
    this.showSections(['profileStatsModal'], [], 'block');
    
    // Reset to Overview tab
    this.switchProfileTab('overview', document.querySelector('.profileTab[data-tab="overview"]'));
    
    // Verify it showed up
    setTimeout(() => {
        const m = document.getElementById('profileStatsModal');
    }, 100);
    
};

// Build game history table on profile page
ChessGame.prototype.buildProfileGameHistory = function() {
    const historyEl = document.getElementById('profileGameHistory');
    if (!historyEl) return;
    
    const gameHistory = safeStorage.getJSON('gameHistory', []);
    if (!gameHistory || gameHistory.length === 0) {
        historyEl.innerHTML = '<div style="color: rgba(255,255,255,0.3); font-size: 13px; text-align: center; padding: 20px 0;">No games played yet. Start a game to see your history!</div>';
        return;
    }
    
    const recentGames = gameHistory.slice(-10).reverse();
    let html = '<div style="overflow-x: auto;"><table style="width: 100%; border-collapse: collapse; font-size: 12px;">';
    html += '<thead><tr style="color: rgba(255,255,255,0.35); text-align: left; border-bottom: 1px solid rgba(255,255,255,0.06);">';
    html += '<th style="padding: 8px 6px; font-weight: 500;">Players</th>';
    html += '<th style="padding: 8px 6px; font-weight: 500;">Result</th>';
    html += '<th style="padding: 8px 6px; font-weight: 500;">Moves</th>';
    html += '<th style="padding: 8px 6px; font-weight: 500;">Date</th></tr></thead><tbody>';
    
    recentGames.forEach(game => {
        const playerName = safeStorage.get('displayName', 'You');
        const playerELO = safeStorage.getInt('userELO', 0);
        const opponent = game.opponent || 'Bot';
        const result = game.result || '—';
        const moves = game.moves || '—';
        const date = game.date || '—';
        const resultColor = result === 'win' ? '#4CAF50' : result === 'loss' ? '#f44336' : result === 'draw' ? '#FFC107' : 'rgba(255,255,255,0.5)';
        const resultIcon = result === 'win' ? '1–0' : result === 'loss' ? '0–1' : result === 'draw' ? '½–½' : '—';
        
        html += '<tr style="border-bottom: 1px solid rgba(255,255,255,0.03);">';
        html += `<td style="padding: 8px 6px;"><span style="color: #fff;">${playerName} (${playerELO})</span><span style="color: rgba(255,255,255,0.3);"> vs </span><span style="color: rgba(255,255,255,0.7);">${opponent}</span></td>`;
        html += `<td style="padding: 8px 6px; color: ${resultColor}; font-weight: 600;">${resultIcon}</td>`;
        html += `<td style="padding: 8px 6px; color: rgba(255,255,255,0.5);">${moves}</td>`;
        html += `<td style="padding: 8px 6px; color: rgba(255,255,255,0.3);">${date}</td>`;
        html += '</tr>';
    });
    
    html += '</tbody></table></div>';
    historyEl.innerHTML = html;
};

// Handle profile picture change
ChessGame.prototype.handleProfilePictureChange = function(event) {
    const file = event.target.files[0];
    if (!file) return;
    
    const reader = new FileReader();
    reader.onload = function(e) {
        const dataUrl = e.target.result;
        safeStorage.set('profilePicture', dataUrl);
        const avatarImg = document.getElementById('profileAvatarImg');
        if (avatarImg) {
            avatarImg.src = dataUrl;
        }
        // Also update sidebar avatar if visible
        const sidebarAvatar = document.querySelector('#sidebarUserProfile [style*="grid-template-columns"]');
        if (sidebarAvatar && window.chessGame) {
            window.chessGame.updateSidebarProfilePic(dataUrl);
        }
    };
    reader.readAsDataURL(file);
};

// Update sidebar profile picture
ChessGame.prototype.updateSidebarProfilePic = function(dataUrl) {
    // The sidebar uses a checkered grid, we can replace its content with an img
    const profileSection = document.getElementById('sidebarUserProfile');
    if (!profileSection) return;
    const avatarContainer = profileSection.querySelector('[style*="grid-template-columns"]');
    if (avatarContainer && dataUrl) {
        avatarContainer.innerHTML = `<img src="${dataUrl}" style="width: 100%; height: 100%; object-fit: cover; border-radius: 8px;" alt="Profile">`;
    }
};

// Switch profile tabs
ChessGame.prototype.switchProfileTab = function(tabName, clickedBtn) {
    // Update tab button styles
    document.querySelectorAll('.profileTab').forEach(btn => {
        btn.style.borderBottomColor = 'transparent';
        btn.style.color = 'rgba(255,255,255,0.45)';
        btn.style.fontWeight = '500';
    });
    if (clickedBtn) {
        clickedBtn.style.borderBottomColor = '#769656';
        clickedBtn.style.color = '#fff';
        clickedBtn.style.fontWeight = '600';
    }
    
    // Show/hide tab content
    document.querySelectorAll('.profileTabContent').forEach(content => {
        content.style.display = 'none';
    });
    const targetContent = document.getElementById('profileTab' + tabName.charAt(0).toUpperCase() + tabName.slice(1));
    if (targetContent) {
        targetContent.style.display = 'block';
    }
    // Friends tab shows live data
    if (tabName === 'friends' && typeof this.loadFriendsList === 'function') {
        this.loadFriendsList();
    }
};

// ====== FRIENDS SYSTEM (chess.com style) ======
// Data model in Firebase Realtime Database:
//   users/{uid}                       profile + online/lastSeen presence
//   usernames/{lowercaseName} -> uid  lookup index for search
//   friends/{uid}/{friendUid}         confirmed friendships (both directions)
//   friendRequests/{toUid}/{fromUid}  incoming requests (+ sentRequests mirror)
//   challenges/{toUid}/{fromUid}      incoming game challenges (+ sentChallenges mirror)

ChessGame.prototype._myProfile = function() {
    const username = safeStorage.get('displayName') ||
        (currentUser && currentUser.email ? currentUser.email.split('@')[0] : 'Player');
    return { username: username, elo: safeStorage.getInt('userELO', 1200) };
};

ChessGame.prototype.setupFriendsPresence = function() {
    if (typeof db === 'undefined' || !db || !currentUser || currentUser.isAnonymous) return;
    const uid = currentUser.uid;

    // Detach listeners from a previous account (logout → login as someone else)
    if (this._presenceUid && this._presenceUid !== uid) {
        db.ref('friendRequests/' + this._presenceUid).off();
        db.ref('challenges/' + this._presenceUid).off();
        db.ref('sentChallenges/' + this._presenceUid).off();
    }
    if (this._presenceUid === uid) return; // already set up for this account
    this._presenceUid = uid;
    this._friendsCache = this._friendsCache || {};

    const me = this._myProfile();

    // Upsert profile + claim username index (idempotent, safe on every login)
    db.ref('users/' + uid).update({
        username: me.username,
        email: currentUser.email || '',
        elo: me.elo,
        lastSeen: firebase.database.ServerValue.TIMESTAMP
    }).catch(() => {});
    if (me.username) {
        db.ref('usernames/' + me.username.toLowerCase()).set(uid).catch(() => {});
    }

    // Presence: online now, auto-offline when the connection drops
    const statusRef = db.ref('users/' + uid + '/online');
    db.ref('.info/connected').on('value', (snap) => {
        if (snap.val() === true) {
            statusRef.onDisconnect().set(false);
            statusRef.set(true).catch(() => {});
            db.ref('users/' + uid + '/lastSeen').set(firebase.database.ServerValue.TIMESTAMP).catch(() => {});
        }
    });

    // Live: incoming friend requests → badge + refresh
    db.ref('friendRequests/' + uid).on('value', (snap) => {
        this._incomingRequests = snap.val() || {};
        this._updateFriendsBadge();
        if (this._friendsPageOpen()) this.loadFriendRequests();
    });

    // Live: incoming game challenges → badge + refresh
    db.ref('challenges/' + uid).on('value', (snap) => {
        this._incomingChallenges = snap.val() || {};
        this._updateFriendsBadge();
        if (this._friendsPageOpen()) this.loadFriendRequests();
    });

    // Live: watch MY outgoing challenges — a decline flips status and lands here
    db.ref('sentChallenges/' + uid).on('child_changed', async (snap) => {
        const ch = snap.val();
        if (!ch || ch.status !== 'declined') return;
        const toUid = snap.key;
        // Clean up: my waiting game listing + both challenge copies
        if (ch.gameId) {
            try { await db.ref('online-games/' + ch.gameId).remove(); } catch (_) {}
        }
        db.ref('sentChallenges/' + uid + '/' + toUid).remove().catch(() => {});
        db.ref('challenges/' + toUid + '/' + uid).remove().catch(() => {});
        this._isWaiting = false;
        this._detachOnlineListeners();
        this.setOnlineStatus('Challenge declined');
        this._friendsToast((ch.toUsername || 'Your friend') + ' declined your challenge');
    });
};

ChessGame.prototype._safeElo = function(v) {
    const n = parseInt(v, 10);
    return isNaN(n) ? 1200 : n;
};

ChessGame.prototype._friendsPageOpen = function() {
    const page = document.getElementById('friendsPage');
    return page && page.style.display !== 'none';
};

ChessGame.prototype._updateFriendsBadge = function() {
    const n = Object.keys(this._incomingRequests || {}).length +
              Object.keys(this._incomingChallenges || {}).length;
    const badge = document.getElementById('sidebarFriendsBadge');
    if (badge) {
        badge.style.display = n > 0 ? 'block' : 'none';
        badge.textContent = n;
    }
    const tabBadge = document.getElementById('friendsReqCount');
    if (tabBadge) {
        tabBadge.style.display = n > 0 ? 'inline-block' : 'none';
        tabBadge.textContent = n;
    }
};

ChessGame.prototype._friendsToast = function(msg) {
    let toast = document.getElementById('friendsToast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'friendsToast';
        toast.style.cssText = 'position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); background: #25252a; color: #fff; padding: 12px 22px; border-radius: 8px; border: 1px solid #769656; font-size: 14px; z-index: 10005; display: none; box-shadow: 0 4px 16px rgba(0,0,0,0.5); max-width: 80vw; text-align: center;';
        document.body.appendChild(toast);
    }
    toast.textContent = msg;
    toast.style.display = 'block';
    clearTimeout(this._friendsToastTimer);
    this._friendsToastTimer = setTimeout(() => { toast.style.display = 'none'; }, 3200);
};

ChessGame.prototype._lastSeenText = function(ts) {
    if (!ts) return 'Offline';
    const diff = Date.now() - ts;
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'Active now';
    if (mins < 60) return 'Active ' + mins + 'm ago';
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return 'Active ' + hrs + 'h ago';
    return 'Active ' + Math.floor(hrs / 24) + 'd ago';
};

// ─── Page open/close ───────────────────────────────────────────────

ChessGame.prototype.showFriendsPage = function() {
    if (typeof db === 'undefined' || !db || !currentUser || currentUser.isAnonymous) {
        alert('Please sign in with an account (not anonymous) to use Friends.');
        return;
    }
    this.setupFriendsPresence();

    // Hide board + profile page, show friends full-page (same pattern as profile)
    const container = document.querySelector('.container');
    const chessSidebar = document.getElementById('chessSidebar');
    const profilePage = document.getElementById('profileStatsModal');
    if (container) container.style.display = 'none';
    if (chessSidebar) chessSidebar.style.display = 'none';
    if (profilePage) profilePage.style.display = 'none';

    const isMobile = window.innerWidth <= 768;
    const page = document.getElementById('friendsPage');
    if (page) {
        page.style.left = isMobile ? '0' : '180px';
        page.style.display = 'block';
    }
    const tab = this._friendsActiveTab || 'list';
    this.switchFriendsTab(tab, document.querySelector('.friendsTab[data-ftab="' + tab + '"]'));
    this.loadFriendsList();
    this.loadFriendRequests();
};

ChessGame.prototype.hideFriendsPage = function() {
    const page = document.getElementById('friendsPage');
    if (page) page.style.display = 'none';
    const container = document.querySelector('.container');
    if (container) container.style.display = '';
    const chessSidebar = document.getElementById('chessSidebar');
    if (chessSidebar) {
        chessSidebar.style.display = 'block';
        requestAnimationFrame(() => chessSidebar.classList.add('sidebar-visible'));
    }
};

ChessGame.prototype.switchFriendsTab = function(tab, btn) {
    this._friendsActiveTab = tab;
    document.querySelectorAll('.friendsTab').forEach(b => {
        b.style.borderBottomColor = 'transparent';
        b.style.color = 'rgba(255,255,255,0.45)';
        b.style.fontWeight = '500';
    });
    if (btn) {
        btn.style.borderBottomColor = '#769656';
        btn.style.color = '#fff';
        btn.style.fontWeight = '600';
    }
    ['List', 'Requests', 'Add'].forEach(name => {
        const el = document.getElementById('friendsTab' + name);
        if (el) el.style.display = 'none';
    });
    const target = document.getElementById('friendsTab' + tab.charAt(0).toUpperCase() + tab.slice(1));
    if (target) target.style.display = 'block';
    if (tab === 'list') this.loadFriendsList();
    if (tab === 'requests') this.loadFriendRequests();
};

// ─── Friends list ──────────────────────────────────────────────────

ChessGame.prototype._friendRowHtml = function(f, compact) {
    const initial = this._escapeHtml((f.username || 'P').charAt(0).toUpperCase());
    const name = this._escapeHtml(f.username || 'Player');
    const status = f.online
        ? '<span style="color: #4CAF50; font-size: 11px; font-weight: 600;">● Online</span>'
        : '<span style="color: rgba(255,255,255,0.3); font-size: 11px;">' + this._lastSeenText(f.lastSeen) + '</span>';
    const actions = compact
        ? '<button onclick="window.chessGame.showChallengePicker(\'' + f.uid + '\')" title="Challenge to a game" style="background: #769656; border: none; color: #fff; font-size: 12px; font-weight: 600; padding: 6px 12px; border-radius: 5px; cursor: pointer;">⚔</button>'
        : '<button onclick="window.chessGame.showChallengePicker(\'' + f.uid + '\')" title="Challenge to a game" style="background: #769656; border: none; color: #fff; font-size: 12px; font-weight: 600; padding: 7px 14px; border-radius: 5px; cursor: pointer;" onmouseover="this.style.background=\'#6b8a4e\'" onmouseout="this.style.background=\'#769656\'">⚔ Challenge</button>' +
          '<button onclick="window.chessGame.removeFriend(\'' + f.uid + '\')" title="Remove friend" style="background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.1); color: rgba(255,255,255,0.4); font-size: 12px; padding: 7px 10px; border-radius: 5px; cursor: pointer;" onmouseover="this.style.color=\'#ff6b6b\'; this.style.borderColor=\'rgba(244,67,54,0.3)\'" onmouseout="this.style.color=\'rgba(255,255,255,0.4)\'; this.style.borderColor=\'rgba(255,255,255,0.1)\'">✕</button>';
    return '<div style="display: flex; align-items: center; gap: 12px; background: #25252a; border: 1px solid rgba(255,255,255,0.06); border-radius: 10px; padding: 12px 16px; margin-bottom: 8px;">' +
        '<div style="position: relative; flex-shrink: 0;">' +
            '<div style="width: 42px; height: 42px; border-radius: 8px; background: #769656; color: #fff; font-size: 18px; font-weight: 700; display: flex; align-items: center; justify-content: center;">' + initial + '</div>' +
            '<span style="position: absolute; bottom: -2px; right: -2px; width: 12px; height: 12px; border-radius: 50%; border: 2px solid #25252a; background: ' + (f.online ? '#4CAF50' : '#555') + ';"></span>' +
        '</div>' +
        '<div style="flex: 1; min-width: 0;">' +
            '<div style="color: #fff; font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">' + name + ' <span style="color: rgba(255,255,255,0.35); font-weight: 400; font-size: 12px;">(' + this._safeElo(f.elo) + ')</span></div>' +
            status +
        '</div>' +
        '<div style="display: flex; align-items: center; gap: 8px; flex-shrink: 0;">' + actions + '</div>' +
    '</div>' +
    '<div id="cp-' + f.uid + '" style="display: none; background: #1f1f24; border: 1px solid rgba(118,150,86,0.4); border-radius: 8px; padding: 10px 14px; margin: -4px 0 8px; align-items: center; gap: 8px;">' +
        '<span style="color: rgba(255,255,255,0.5); font-size: 12px; flex: 1;">Time control:</span>' +
        '<button onclick="window.chessGame._sendChallenge(\'' + f.uid + '\', \'bullet\')" style="background: rgba(255,255,255,0.08); border: none; color: #fff; font-size: 12px; padding: 6px 12px; border-radius: 5px; cursor: pointer;" onmouseover="this.style.background=\'#769656\'" onmouseout="this.style.background=\'rgba(255,255,255,0.08)\'">⚡ Bullet</button>' +
        '<button onclick="window.chessGame._sendChallenge(\'' + f.uid + '\', \'blitz\')" style="background: rgba(255,255,255,0.08); border: none; color: #fff; font-size: 12px; padding: 6px 12px; border-radius: 5px; cursor: pointer;" onmouseover="this.style.background=\'#769656\'" onmouseout="this.style.background=\'rgba(255,255,255,0.08)\'">🔥 Blitz</button>' +
        '<button onclick="window.chessGame._sendChallenge(\'' + f.uid + '\', \'rapid\')" style="background: rgba(255,255,255,0.08); border: none; color: #fff; font-size: 12px; padding: 6px 12px; border-radius: 5px; cursor: pointer;" onmouseover="this.style.background=\'#769656\'" onmouseout="this.style.background=\'rgba(255,255,255,0.08)\'">⏱ Rapid</button>' +
        '<button onclick="window.chessGame.showChallengePicker(\'' + f.uid + '\')" style="background: none; border: none; color: rgba(255,255,255,0.4); font-size: 14px; cursor: pointer; padding: 4px 6px;">✕</button>' +
    '</div>';
};

ChessGame.prototype._renderFriendsInto = function(el, rows, compact) {
    if (!el) return;
    if (!rows || rows.length === 0) {
        el.innerHTML = '<div style="color: rgba(255,255,255,0.3); font-size: 13px; text-align: center; padding: 40px 0;">No friends yet — use the <b>+ Add Friend</b> tab to find players!</div>';
        return;
    }
    el.innerHTML = rows.map(f => this._friendRowHtml(f, compact)).join('');
};

ChessGame.prototype.loadFriendsList = async function() {
    const listEl = document.getElementById('friendsListMain');
    const profileEl = document.getElementById('profileFriendsList');
    if (!db || !currentUser) {
        this._renderFriendsInto(listEl, [], false);
        return;
    }
    try {
        const snap = await db.ref('friends/' + currentUser.uid).once('value');
        const friends = snap.val() || {};
        const uids = Object.keys(friends);

        // Count on tab + profile header
        const countEl = document.getElementById('friendsTabCount');
        if (countEl) countEl.textContent = uids.length > 0 ? '(' + uids.length + ')' : '';
        const profCount = document.getElementById('profileFriendsCount');
        if (profCount) profCount.textContent = uids.length;

        if (uids.length === 0) {
            this._allFriends = [];
            this._renderFriendsInto(listEl, [], false);
            this._renderFriendsInto(profileEl, [], true);
            return;
        }

        // Enrich with live profile data (online status, current elo)
        const rows = await Promise.all(uids.map(async (fuid) => {
            let prof = {};
            try { prof = (await db.ref('users/' + fuid).once('value')).val() || {}; } catch (_) {}
            const f = {
                uid: fuid,
                username: String(prof.username || friends[fuid].username || 'Player'),
                elo: prof.elo || friends[fuid].elo || 1200,
                online: !!prof.online,
                lastSeen: prof.lastSeen || 0
            };
            (this._friendsCache = this._friendsCache || {})[fuid] = f;
            return f;
        }));

        // chess.com order: online friends first, then alphabetical
        rows.sort((a, b) => ((b.online ? 1 : 0) - (a.online ? 1 : 0)) ||
                            a.username.localeCompare(b.username));
        this._allFriends = rows;

        const filter = (document.getElementById('friendsFilterInput') || {}).value || '';
        const visible = filter ? rows.filter(f => f.username.toLowerCase().includes(filter.toLowerCase())) : rows;
        this._renderFriendsInto(listEl, visible, false);
        this._renderFriendsInto(profileEl, rows.slice(0, 5), true);
    } catch (e) {
        console.error('[Friends] loadFriendsList error:', e);
        if (listEl) listEl.innerHTML = '<div style="color: #ff6b6b; font-size: 13px; text-align: center; padding: 30px 0;">Could not load friends. Check your connection.</div>';
    }
};

ChessGame.prototype.filterFriendsList = function(query) {
    const listEl = document.getElementById('friendsListMain');
    const rows = (this._allFriends || []);
    const q = (query || '').trim().toLowerCase();
    const visible = q ? rows.filter(f => f.username.toLowerCase().includes(q)) : rows;
    this._renderFriendsInto(listEl, visible, false);
};

ChessGame.prototype.removeFriend = async function(fuid) {
    if (!db || !currentUser) return;
    const f = (this._friendsCache || {})[fuid];
    if (!confirm('Remove ' + ((f && f.username) || 'this player') + ' from your friends?')) return;
    try {
        await db.ref('friends/' + currentUser.uid + '/' + fuid).remove();
        await db.ref('friends/' + fuid + '/' + currentUser.uid).remove();
        this._friendsToast('Friend removed');
        this.loadFriendsList();
    } catch (e) {
        console.error('[Friends] removeFriend error:', e);
        this._friendsToast('Could not remove friend');
    }
};

// ─── Friend requests ───────────────────────────────────────────────

ChessGame.prototype.loadFriendRequests = async function() {
    const chSection = document.getElementById('friendsChallengeSection');
    const chEl = document.getElementById('friendsChallenges');
    const inEl = document.getElementById('friendsRequestsIn');
    const outEl = document.getElementById('friendsRequestsOut');
    if (!chEl || !inEl || !outEl || !db || !currentUser) return;

    const emptyNote = (text) => '<div style="color: rgba(255,255,255,0.25); font-size: 12px; padding: 10px 0;">' + text + '</div>';

    // ── Game challenges (incoming) ──
    const challenges = this._incomingChallenges || {};
    const chUids = Object.keys(challenges);
    chSection.style.display = chUids.length > 0 ? 'block' : 'none';
    chEl.innerHTML = chUids.map((fromUid) => {
        const c = challenges[fromUid];
        const name = this._escapeHtml(c.fromUsername || 'Player');
        const tc = this._escapeHtml(c.timeControl || 'rapid');
        return '<div style="display: flex; align-items: center; gap: 12px; background: #25252a; border: 1px solid rgba(118,150,86,0.35); border-radius: 10px; padding: 12px 16px; margin-bottom: 8px;">' +
            '<span style="font-size: 20px;">⚔</span>' +
            '<div style="flex: 1; min-width: 0;">' +
                '<div style="color: #fff; font-size: 14px; font-weight: 600;">' + name + ' <span style="color: rgba(255,255,255,0.35); font-weight: 400; font-size: 12px;">(' + this._safeElo(c.fromElo) + ')</span></div>' +
                '<div style="color: rgba(255,255,255,0.4); font-size: 11px;">challenges you to ' + tc + '</div>' +
            '</div>' +
            '<button onclick="window.chessGame.acceptChallenge(\'' + fromUid + '\')" style="background: #769656; border: none; color: #fff; font-size: 12px; font-weight: 600; padding: 7px 14px; border-radius: 5px; cursor: pointer;">Accept</button>' +
            '<button onclick="window.chessGame.declineChallenge(\'' + fromUid + '\')" style="background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.1); color: rgba(255,255,255,0.5); font-size: 12px; padding: 7px 12px; border-radius: 5px; cursor: pointer;">Decline</button>' +
        '</div>';
    }).join('');

    // ── Incoming friend requests ──
    const reqs = this._incomingRequests || {};
    const reqUids = Object.keys(reqs);
    inEl.innerHTML = reqUids.length === 0 ? emptyNote('No incoming requests') : reqUids.map((fromUid) => {
        const r = reqs[fromUid];
        const name = this._escapeHtml(r.fromUsername || 'Player');
        return '<div style="display: flex; align-items: center; gap: 12px; background: #25252a; border: 1px solid rgba(255,255,255,0.06); border-radius: 10px; padding: 12px 16px; margin-bottom: 8px;">' +
            '<div style="width: 38px; height: 38px; border-radius: 8px; background: #5b8cbf; color: #fff; font-size: 16px; font-weight: 700; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">' + this._escapeHtml((r.fromUsername || 'P').charAt(0).toUpperCase()) + '</div>' +
            '<div style="flex: 1; min-width: 0;">' +
                '<div style="color: #fff; font-size: 14px; font-weight: 600;">' + name + ' <span style="color: rgba(255,255,255,0.35); font-weight: 400; font-size: 12px;">(' + this._safeElo(r.fromElo) + ')</span></div>' +
                '<div style="color: rgba(255,255,255,0.4); font-size: 11px;">wants to be your friend</div>' +
            '</div>' +
            '<button onclick="window.chessGame.acceptFriendRequest(\'' + fromUid + '\')" style="background: #769656; border: none; color: #fff; font-size: 12px; font-weight: 600; padding: 7px 14px; border-radius: 5px; cursor: pointer;">Accept</button>' +
            '<button onclick="window.chessGame.declineFriendRequest(\'' + fromUid + '\')" style="background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.1); color: rgba(255,255,255,0.5); font-size: 12px; padding: 7px 12px; border-radius: 5px; cursor: pointer;">Decline</button>' +
        '</div>';
    }).join('');

    // ── Outgoing (sent) requests ──
    try {
        const snap = await db.ref('sentRequests/' + currentUser.uid).once('value');
        const sent = snap.val() || {};
        const sentUids = Object.keys(sent);
        outEl.innerHTML = sentUids.length === 0 ? emptyNote('No sent requests') : sentUids.map((toUid) => {
            const r = sent[toUid];
            const name = this._escapeHtml(r.toUsername || 'Player');
            return '<div style="display: flex; align-items: center; gap: 12px; background: #25252a; border: 1px solid rgba(255,255,255,0.06); border-radius: 10px; padding: 12px 16px; margin-bottom: 8px;">' +
                '<div style="width: 38px; height: 38px; border-radius: 8px; background: #555; color: #fff; font-size: 16px; font-weight: 700; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">' + this._escapeHtml((r.toUsername || 'P').charAt(0).toUpperCase()) + '</div>' +
                '<div style="flex: 1; min-width: 0;">' +
                    '<div style="color: #fff; font-size: 14px; font-weight: 600;">' + name + '</div>' +
                    '<div style="color: rgba(255,255,255,0.4); font-size: 11px;">request pending…</div>' +
                '</div>' +
                '<button onclick="window.chessGame.cancelFriendRequest(\'' + toUid + '\')" style="background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.1); color: rgba(255,255,255,0.5); font-size: 12px; padding: 7px 12px; border-radius: 5px; cursor: pointer;">Cancel</button>' +
            '</div>';
        }).join('');
    } catch (e) {
        outEl.innerHTML = emptyNote('Could not load sent requests');
    }
};

ChessGame.prototype.sendFriendRequest = async function(toUid) {
    if (!db || !currentUser || toUid === currentUser.uid) return;
    const me = this._myProfile();
    const target = (this._searchResultsCache || {})[toUid];
    try {
        await db.ref('friendRequests/' + toUid + '/' + currentUser.uid).set({
            fromUsername: me.username,
            fromElo: me.elo,
            createdAt: firebase.database.ServerValue.TIMESTAMP
        });
        await db.ref('sentRequests/' + currentUser.uid + '/' + toUid).set({
            toUsername: (target && target.username) || '',
            createdAt: firebase.database.ServerValue.TIMESTAMP
        });
        this._friendsToast('Friend request sent to ' + ((target && target.username) || 'player'));
        (this._sentRequestUids = this._sentRequestUids || {})[toUid] = true;
        this._renderSearchResults();
    } catch (e) {
        console.error('[Friends] sendFriendRequest error:', e);
        this._friendsToast('Could not send request');
    }
};

ChessGame.prototype.acceptFriendRequest = async function(fromUid) {
    if (!db || !currentUser) return;
    const req = (this._incomingRequests || {})[fromUid];
    const me = this._myProfile();
    const now = firebase.database.ServerValue.TIMESTAMP;
    try {
        // Friendship is written in BOTH directions so each user sees it in their list
        await db.ref('friends/' + currentUser.uid + '/' + fromUid).set({
            username: (req && req.fromUsername) || 'Player',
            elo: (req && req.fromElo) || 1200,
            since: now
        });
        await db.ref('friends/' + fromUid + '/' + currentUser.uid).set({
            username: me.username,
            elo: me.elo,
            since: now
        });
        await db.ref('friendRequests/' + currentUser.uid + '/' + fromUid).remove();
        await db.ref('sentRequests/' + fromUid + '/' + currentUser.uid).remove();
        this._friendsToast('You are now friends with ' + ((req && req.fromUsername) || 'player') + ' 🎉');
        this.loadFriendRequests();
        this.loadFriendsList();
    } catch (e) {
        console.error('[Friends] acceptFriendRequest error:', e);
        this._friendsToast('Could not accept request');
    }
};

ChessGame.prototype.declineFriendRequest = async function(fromUid) {
    if (!db || !currentUser) return;
    try {
        await db.ref('friendRequests/' + currentUser.uid + '/' + fromUid).remove();
        await db.ref('sentRequests/' + fromUid + '/' + currentUser.uid).remove();
    } catch (e) {
        console.error('[Friends] declineFriendRequest error:', e);
    }
};

ChessGame.prototype.cancelFriendRequest = async function(toUid) {
    if (!db || !currentUser) return;
    try {
        await db.ref('sentRequests/' + currentUser.uid + '/' + toUid).remove();
        await db.ref('friendRequests/' + toUid + '/' + currentUser.uid).remove();
        this.loadFriendRequests();
    } catch (e) {
        console.error('[Friends] cancelFriendRequest error:', e);
    }
};

// ─── Challenges (friend → online game) ─────────────────────────────

ChessGame.prototype.showChallengePicker = function(fuid) {
    const el = document.getElementById('cp-' + fuid);
    if (!el) return;
    const opening = el.style.display === 'none';
    // Close any other open picker
    document.querySelectorAll('[id^="cp-"]').forEach(p => { p.style.display = 'none'; });
    if (opening) el.style.display = 'flex';
};

ChessGame.prototype._sendChallenge = async function(fuid, timeControl) {
    if (!db || !currentUser) return;
    const f = (this._friendsCache || {})[fuid] || {};
    try {
        // Create a waiting online game (puts us in waiting state), then link it
        await this.createOnlineGameListing(timeControl);
        const gameId = this.onlineGameId;
        if (!gameId) throw new Error('game listing failed');

        const me = this._myProfile();
        const data = {
            gameId: gameId,
            fromUsername: me.username,
            fromElo: me.elo,
            toUsername: f.username || '',
            timeControl: timeControl,
            status: 'pending',
            createdAt: firebase.database.ServerValue.TIMESTAMP
        };
        await db.ref('challenges/' + fuid + '/' + currentUser.uid).set(data);
        await db.ref('sentChallenges/' + currentUser.uid + '/' + fuid).set(data);
        const tcName = timeControl.charAt(0).toUpperCase() + timeControl.slice(1);
        this._friendsToast('⚔ ' + tcName + ' challenge sent to ' + (f.username || 'your friend'));
        this.hideFriendsPage(); // back to the board — waiting status shows there
    } catch (e) {
        console.error('[Friends] sendChallenge error:', e);
        this._friendsToast('Could not send challenge');
    }
};

ChessGame.prototype.acceptChallenge = async function(fromUid) {
    if (!db || !currentUser) return;
    const ch = (this._incomingChallenges || {})[fromUid];
    if (!ch || !ch.gameId) return;
    try {
        // Verify the game still exists and is waiting (challenger may have cancelled)
        const snap = await db.ref('online-games/' + ch.gameId).once('value');
        if (!snap.exists() || snap.val().status !== 'waiting') {
            this._friendsToast('That challenge has expired');
            await db.ref('challenges/' + currentUser.uid + '/' + fromUid).remove();
            await db.ref('sentChallenges/' + fromUid + '/' + currentUser.uid).remove();
            return;
        }
        await this.joinOnlineGame(ch.gameId);
        await db.ref('challenges/' + currentUser.uid + '/' + fromUid).remove();
        await db.ref('sentChallenges/' + fromUid + '/' + currentUser.uid).remove();
        this.hideFriendsPage();
    } catch (e) {
        console.error('[Friends] acceptChallenge error:', e);
        this._friendsToast('Could not join: ' + (e.message || 'error'));
    }
};

ChessGame.prototype.declineChallenge = async function(fromUid) {
    if (!db || !currentUser) return;
    try {
        // Flip status on both copies — the challenger's sentChallenges listener
        // sees 'declined', removes their waiting game, and cleans everything up
        await db.ref('challenges/' + currentUser.uid + '/' + fromUid).update({ status: 'declined' });
        await db.ref('sentChallenges/' + fromUid + '/' + currentUser.uid).update({ status: 'declined' });
    } catch (e) {
        console.error('[Friends] declineChallenge error:', e);
    }
};

// ─── User search (Add Friend tab) ──────────────────────────────────

ChessGame.prototype._debounceFriendSearch = function(query) {
    clearTimeout(this._friendSearchTimer);
    this._friendSearchTimer = setTimeout(() => this.searchUsers(query), 300);
};

ChessGame.prototype.searchUsers = async function(query) {
    const resultsEl = document.getElementById('friendSearchResults');
    if (!resultsEl || !db || !currentUser) return;
    const q = (query || '').trim().toLowerCase();
    if (q.length < 2) {
        resultsEl.innerHTML = '<div style="color: rgba(255,255,255,0.3); font-size: 13px; text-align: center; padding: 40px 0;">Type at least 2 characters to search for players</div>';
        return;
    }
    resultsEl.innerHTML = '<div style="color: rgba(255,255,255,0.3); font-size: 13px; text-align: center; padding: 30px 0;">Searching…</div>';
    try {
        // Prefix search on the lowercase username index
        const snap = await db.ref('usernames').orderByKey().startAt(q).endAt(q + '￿').limitToFirst(10).once('value'); // ￿ = highest unicode char (prefix-search trick)
        const matches = snap.val() || {};

        // Refresh relationship state so buttons render correctly
        const [friendsSnap, sentSnap] = await Promise.all([
            db.ref('friends/' + currentUser.uid).once('value'),
            db.ref('sentRequests/' + currentUser.uid).once('value')
        ]);
        this._friendUids = friendsSnap.val() || {};
        this._sentRequestUids = sentSnap.val() || {};

        const uids = Object.keys(matches).map(name => matches[name]).filter(uid => uid !== currentUser.uid);
        const profiles = await Promise.all(uids.map(async (uid) => {
            const p = (await db.ref('users/' + uid).once('value')).val() || {};
            return { uid: uid, username: String(p.username || 'Player'), elo: p.elo || 1200, online: !!p.online };
        }));
        this._searchResultsCache = {};
        profiles.forEach(p => { this._searchResultsCache[p.uid] = p; });
        this._searchResults = profiles;
        this._renderSearchResults();
    } catch (e) {
        console.error('[Friends] searchUsers error:', e);
        resultsEl.innerHTML = '<div style="color: #ff6b6b; font-size: 13px; text-align: center; padding: 30px 0;">Search failed. Try again.</div>';
    }
};

ChessGame.prototype._renderSearchResults = function() {
    const resultsEl = document.getElementById('friendSearchResults');
    if (!resultsEl) return;
    const profiles = this._searchResults || [];
    if (profiles.length === 0) {
        resultsEl.innerHTML = '<div style="color: rgba(255,255,255,0.3); font-size: 13px; text-align: center; padding: 40px 0;">No players found with that username</div>';
        return;
    }
    resultsEl.innerHTML = profiles.map((p) => {
        const name = this._escapeHtml(p.username);
        const initial = this._escapeHtml(p.username.charAt(0).toUpperCase());
        let action;
        if (this._friendUids && this._friendUids[p.uid]) {
            action = '<span style="color: #769656; font-size: 12px; font-weight: 600; padding: 7px 12px;">✓ Friends</span>';
        } else if (this._sentRequestUids && this._sentRequestUids[p.uid]) {
            action = '<span style="color: rgba(255,255,255,0.35); font-size: 12px; padding: 7px 12px;">Request sent</span>';
        } else {
            action = '<button onclick="window.chessGame.sendFriendRequest(\'' + p.uid + '\')" style="background: #769656; border: none; color: #fff; font-size: 12px; font-weight: 600; padding: 7px 14px; border-radius: 5px; cursor: pointer;" onmouseover="this.style.background=\'#6b8a4e\'" onmouseout="this.style.background=\'#769656\'">+ Add Friend</button>';
        }
        return '<div style="display: flex; align-items: center; gap: 12px; background: #25252a; border: 1px solid rgba(255,255,255,0.06); border-radius: 10px; padding: 12px 16px; margin-bottom: 8px;">' +
            '<div style="position: relative; flex-shrink: 0;">' +
                '<div style="width: 42px; height: 42px; border-radius: 8px; background: #5b8cbf; color: #fff; font-size: 18px; font-weight: 700; display: flex; align-items: center; justify-content: center;">' + initial + '</div>' +
                (p.online ? '<span style="position: absolute; bottom: -2px; right: -2px; width: 12px; height: 12px; border-radius: 50%; border: 2px solid #25252a; background: #4CAF50;"></span>' : '') +
            '</div>' +
            '<div style="flex: 1; min-width: 0;">' +
                '<div style="color: #fff; font-size: 14px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">' + name + '</div>' +
                '<div style="color: rgba(255,255,255,0.35); font-size: 11px;">ELO ' + this._safeElo(p.elo) + (p.online ? ' · <span style="color: #4CAF50;">Online</span>' : '') + '</div>' +
            '</div>' + action +
        '</div>';
    }).join('');
};

// Apply board theme from profile page
ChessGame.prototype.applyTheme = function(theme) {
    safeStorage.set('boardTheme', theme);
    if (this.setBoardTheme) {
        this.setBoardTheme(theme);
    }
    
    // Highlight selected theme button in profile
    document.querySelectorAll('[data-theme]').forEach(btn => {
        if (btn.getAttribute('data-theme') === theme) {
            btn.style.border = '2px solid #fff';
            btn.style.boxShadow = '0 0 8px rgba(255,255,255,0.3)';
        } else {
            btn.style.border = '2px solid rgba(255,255,255,0.2)';
            btn.style.boxShadow = 'none';
        }
    });
};

// Save completed game to history for profile page display
ChessGame.prototype.saveGameToHistory = function(result, message, botDisplayName) {
    const history = safeStorage.getJSON('gameHistory', []);
    const now = new Date();
    const dateStr = now.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    const moveCount = this.moveHistory ? this.moveHistory.length : 0;
    
    history.push({
        result: result,
        opponent: botDisplayName || this.getBotDisplayName(),
        moves: moveCount,
        date: dateStr,
        message: message
    });
    
    // Keep only last 50 games
    if (history.length > 50) {
        history.splice(0, history.length - 50);
    }
    
    safeStorage.setJSON('gameHistory', history);
    
    // Also save previous ELO for trend tracking
    const currentELO = safeStorage.getInt('userELO', 0);
    if (currentELO > 0) {
        safeStorage.setInt('prevELO', currentELO);
    }
    
    // Track games played
    const gamesPlayed = safeStorage.getInt('gamesPlayed', 0);
    safeStorage.setInt('gamesPlayed', gamesPlayed + 1);
    
    if (result === 'win') {
        const wins = safeStorage.getInt('wins', 0);
        safeStorage.setInt('wins', wins + 1);
    } else if (result === 'loss' || result === 'resign') {
        // A resignation is a loss, not a draw
        const losses = safeStorage.getInt('losses', 0);
        safeStorage.setInt('losses', losses + 1);
    } else {
        const draws = safeStorage.getInt('draws', 0);
        safeStorage.setInt('draws', draws + 1);
    }
    
    // Update views
    const views = safeStorage.getInt('viewsCount', 0);
    safeStorage.setInt('viewsCount', views + 1);
    
    // Update streak — only increment if it's a new calendar day (local timezone)
    const today = new Date().toLocaleDateString('en-CA'); // ISO date: YYYY-MM-DD
    const lastPlayedDate = safeStorage.get('lastPlayedDate', '');
    if (lastPlayedDate !== today) {
        safeStorage.set('lastPlayedDate', today);
        const streak = safeStorage.getInt('dailyStreak', 0);
        // If last played was yesterday, increment streak; otherwise start at 1
        const yesterday = new Date(Date.now() - 86400000).toLocaleDateString('en-CA');
        if (lastPlayedDate === yesterday) {
            safeStorage.setInt('dailyStreak', streak + 1);
        } else {
            safeStorage.setInt('dailyStreak', 1);
        }
    }
};

// Helper to close profile dropdown
function closeProfileDropdown() {
    const dropdown = document.getElementById('profileDropdown');
    if (dropdown) dropdown.style.display = 'none';
}

// Helper to open profile dropdown
function openProfileDropdown() {
    const dropdown = document.getElementById('profileDropdown');
    if (dropdown) {
        dropdown.style.display = 'flex';
        // Update profile info in dropdown
        updateDropdownProfile();
    }
}

// Update profile info in dropdown header
function updateDropdownProfile() {
    const displayNameEl = document.getElementById('dropdownDisplayName');
    const eloEl = document.getElementById('dropdownELO');
    const avatarImg = document.getElementById('dropdownAvatarImg');
    const avatarFallback = document.getElementById('dropdownAvatarFallback');
    
    if (!displayNameEl || !eloEl || !avatarImg || !avatarFallback) return;
    
    // Get user info from storage
    const displayName = safeStorage.get('displayName') || 'Player';
    const userELO = safeStorage.getInt('userELO', 0);
    const savedPic = safeStorage.get('profilePicture', '');
    
    // Update display name
    displayNameEl.textContent = displayName;
    
    // Update ELO
    eloEl.textContent = userELO > 0 ? `Rating: ${userELO}` : 'Rating: Unrated';
    
    // Update avatar
    if (savedPic) {
        avatarImg.src = savedPic;
        avatarImg.style.display = 'block';
        avatarFallback.style.display = 'none';
    } else {
        avatarImg.style.display = 'none';
        avatarFallback.style.display = 'block';
        avatarFallback.textContent = '♟';
    }
}

// Helper to toggle profile dropdown
function toggleProfileDropdown() {
    const dropdown = document.getElementById('profileDropdown');
    if (dropdown) {
        dropdown.style.display = dropdown.style.display === 'none' ? 'flex' : 'none';
    }
}

// Setup Firebase auth event listeners when DOM is ready
document.addEventListener('DOMContentLoaded', () => {
    // Bottom-right corner indicator - show login modal
    const cornerIndicator = document.getElementById('cornerIndicator');
    if (cornerIndicator) {
        cornerIndicator.addEventListener('click', () => {
            if (currentUser) {
                // Already logged in, show logout confirmation
                if (confirm('Do you want to logout?')) {
                    if (auth) {
                        auth.signOut();
                        // UI reset handled by onAuthStateChanged(null) callback
                    }
                }
            } else {
                // Not logged in, show login modal
                const authModal = document.getElementById('authModal');
                const authError = document.getElementById('authError');
                const authSuccess = document.getElementById('authSuccess');
                if (authModal) authModal.style.display = 'flex';
                if (authError) authError.style.display = 'none';
                if (authSuccess) authSuccess.style.display = 'none';
            }
        });
    }
    
    // Close auth modal
    const closeAuthModal = document.getElementById('closeAuthModal');
    if (closeAuthModal) {
        closeAuthModal.addEventListener('click', () => {
            const authModal = document.getElementById('authModal');
            if (authModal) authModal.style.display = 'none';
        });
    }
    
    // Toggle between login and signup forms
    const showSignupBtn = document.getElementById('showSignupBtn');
    if (showSignupBtn) {
        showSignupBtn.addEventListener('click', (e) => {
            e.preventDefault();
            const loginForm = document.getElementById('loginForm');
            const signupForm = document.getElementById('signupForm');
            const authTitle = document.getElementById('authTitle');
            if (loginForm) loginForm.style.display = 'none';
            if (signupForm) signupForm.style.display = 'block';
            if (authTitle) authTitle.textContent = 'Sign Up';
        });
    }
    
    const showLoginBtn = document.getElementById('showLoginBtn');
    if (showLoginBtn) {
        showLoginBtn.addEventListener('click', (e) => {
            e.preventDefault();
            const signupForm = document.getElementById('signupForm');
            const loginForm = document.getElementById('loginForm');
            const authTitle = document.getElementById('authTitle');
            if (signupForm) signupForm.style.display = 'none';
            if (loginForm) loginForm.style.display = 'block';
            if (authTitle) authTitle.textContent = 'Login';
        });
    }
    
    // Login button
    const loginBtn = document.getElementById('loginBtn');
    if (loginBtn) {
        loginBtn.addEventListener('click', async () => {
            console.log('🔑 Login button clicked, auth available:', !!auth);
            const errorDiv = document.getElementById('authError');
            try {
                const emailInput = document.getElementById('loginEmail');
                const passwordInput = document.getElementById('loginPassword');
                
                if (!emailInput || !passwordInput) {
                    console.error('Login form elements not found!');
                    if (errorDiv) {
                        errorDiv.textContent = 'Error: Login form not found in page';
                        errorDiv.style.display = 'block';
                    }
                    return;
                }
                
                const email = emailInput.value;
                const password = passwordInput.value;
                
                if (!email || !password) {
                    if (errorDiv) {
                        errorDiv.textContent = 'Please fill in all fields';
                        errorDiv.style.display = 'block';
                    }
                    return;
                }
                
                if (!auth) throw new Error('Firebase not configured - try hard refreshing (Cmd+Shift+R)');
                console.log('🔑 Attempting Firebase login...');
                
                // Add a timeout so login doesn't hang forever if Firebase is unreachable
                const loginPromise = auth.signInWithEmailAndPassword(email, password);
                const timeoutPromise = new Promise((_, reject) =>
                    setTimeout(() => reject(new Error('Login timed out — Firebase auth server is not responding. Your Firebase project may have been deleted or auth disabled.')), 15000)
                );
                await Promise.race([loginPromise, timeoutPromise]);
                console.log('🔑 Login successful!');
                const authModal = document.getElementById('authModal');
                if (authModal) authModal.style.display = 'none';
            } catch (error) {
                console.error('🔑 Login error:', error);
                if (errorDiv) {
                    errorDiv.textContent = error.message;
                    errorDiv.style.display = 'block';
                }
            }
        });
    }
    
    // Signup button
    const signupBtn = document.getElementById('signupBtn');
    if (signupBtn) {
        signupBtn.addEventListener('click', async () => {
            console.log('🔑 Signup button clicked, auth available:', !!auth);
            const errorDiv = document.getElementById('authError');
            const successDiv = document.getElementById('authSuccess');
            try {
                const usernameInput = document.getElementById('signupUsername');
                const emailInput = document.getElementById('signupEmail');
                const passwordInput = document.getElementById('signupPassword');
                
                if (!usernameInput || !emailInput || !passwordInput) {
                    if (errorDiv) {
                        errorDiv.textContent = 'Error: Signup form not found';
                        errorDiv.style.display = 'block';
                    }
                    return;
                }
                
                const username = usernameInput.value;
                const email = emailInput.value;
                const password = passwordInput.value;
                
                if (!username || !email || !password) {
                    if (errorDiv) {
                        errorDiv.textContent = 'Please fill in all fields';
                        errorDiv.style.display = 'block';
                    }
                    return;
                }
                
                if (password.length < 6) {
                    if (errorDiv) {
                        errorDiv.textContent = 'Password must be at least 6 characters';
                        errorDiv.style.display = 'block';
                    }
                    return;
                }
                
                if (!auth) throw new Error('Firebase not configured. Please set up Firebase first.');
                const userCredential = await auth.createUserWithEmailAndPassword(email, password);
                
                // Save user profile to Realtime Database
                await db.ref('users/' + userCredential.user.uid).set({
                    username: username,
                    email: email,
                    elo: 1200,
                    gamesPlayed: 0,
                    createdAt: firebase.database.ServerValue.TIMESTAMP
                });
                
                if (successDiv) {
                    successDiv.textContent = 'Account created! Logging you in...';
                    successDiv.style.display = 'block';
                }
                if (errorDiv) errorDiv.style.display = 'none';
                
                setTimeout(() => {
                    const authModal = document.getElementById('authModal');
                    if (authModal) authModal.style.display = 'none';
                }, 1000);
            } catch (error) {
                if (errorDiv) {
                    errorDiv.textContent = error.message;
                    errorDiv.style.display = 'block';
                }
                if (successDiv) successDiv.style.display = 'none';
            }
        });
    }
    
    // Settings button (main profile)
    const profileSettingsBtn = document.getElementById('profileSettingsBtn');
    if (profileSettingsBtn) {
        profileSettingsBtn.addEventListener('mouseenter', () => {
            openProfileDropdown();
        });
    }
    
    // Settings button (sidebar profile)
    const sidebarSettingsBtn = document.getElementById('sidebarSettingsBtn');
    if (sidebarSettingsBtn) {
        sidebarSettingsBtn.addEventListener('mouseenter', () => {
            openProfileDropdown();
        });
    }
    
    // Sidebar user profile hover area
    const sidebarUserProfile = document.getElementById('sidebarUserProfile');
    if (sidebarUserProfile) {
        sidebarUserProfile.addEventListener('mouseenter', () => {
            openProfileDropdown();
        });
    }
    
    // Profile dropdown itself - keep open while hovering
    const profileDropdown = document.getElementById('profileDropdown');
    if (profileDropdown) {
        profileDropdown.addEventListener('mouseleave', () => {
            closeProfileDropdown();
        });
    }
    
    // Close dropdown when mouse leaves sidebar profile area
    if (sidebarUserProfile) {
        sidebarUserProfile.addEventListener('mouseleave', () => {
            // Only close if we're not hovering the dropdown
            setTimeout(() => {
                const dropdown = document.getElementById('profileDropdown');
                if (dropdown && !dropdown.matches(':hover')) {
                    closeProfileDropdown();
                }
            }, 100);
        });
    }
    
    // Logout button
    const logoutBtn = document.getElementById('logoutBtn');
    if (logoutBtn) {
        logoutBtn.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            
            try {
                closeProfileDropdown();
                
                if (auth) {
                    await auth.signOut();
                    // UI reset handled by onAuthStateChanged(null) callback
                    // No alert() — it blocks the event loop and prevents the callback from firing
                } else {
                    console.error('❌ Firebase auth not initialized');
                    alert('Error: Authentication service not available.');
                }
            } catch (error) {
                console.error('❌ Logout error:', error);
                alert('Logout failed: ' + error.message);
            }
        });
    } else {
        console.error('❌ Logout button not found in DOM');
    }
    
    // All Settings button
    const allSettingsBtn = document.getElementById('allSettingsBtn');
    if (allSettingsBtn) {
        allSettingsBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            closeProfileDropdown();
            window.chessGame.showSections(['boardThemeModal'], [], 'flex');
        });
    }
    
    // Customize Sidebar button
    const customizeSidebarBtn = document.getElementById('customizeSidebarBtn');
    if (customizeSidebarBtn) {
        customizeSidebarBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            closeProfileDropdown();
            window.chessGame.showSections(['pieceStyleModal'], [], 'flex');
        });
    }
    
    // Light UI button
    const lightUIBtn = document.getElementById('lightUIBtn');
    if (lightUIBtn) {
        lightUIBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            closeProfileDropdown();
            alert('Light UI coming soon!');
        });
    }
    
    // Collapse button — toggle sidebar
    const collapseBtn = document.getElementById('collapseBtn');
    if (collapseBtn) {
        collapseBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            closeProfileDropdown();
            toggleSidebar();
        });
    }
    
    // Contempt slider wiring (in Settings dropdown)
    const contemptSlider = document.getElementById('contemptSlider');
    if (contemptSlider) {
        contemptSlider.addEventListener('input', (e) => {
            const val = parseInt(e.target.value);
            window.chessGame._setContempt(val);
            // Sync number input
            const numInput = document.getElementById('contemptValueInput');
            if (numInput) numInput.value = val;
        });
    }
    // Also wire number input for contempt
    const contemptNumInput = document.getElementById('contemptValueInput');
    if (contemptNumInput) {
        contemptNumInput.addEventListener('change', (e) => {
            const val = parseInt(e.target.value);
            if (!isNaN(val)) {
                const clamped = Math.max(-100, Math.min(100, val));
                e.target.value = clamped;
                if (contemptSlider) contemptSlider.value = clamped;
                window.chessGame._setContempt(clamped);
            }
        });
    }
    
    // Help & Support button
    const helpSupportBtn = document.getElementById('helpSupportBtn');
    if (helpSupportBtn) {
        helpSupportBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            closeProfileDropdown();
            showTutorial();
        });
    }
    
    // Board Theme Selection
    document.querySelectorAll('.board-theme-option').forEach(option => {
        option.addEventListener('click', () => {
            const theme = option.dataset.theme;
            safeStorage.set('boardTheme', theme);
            window.chessGame.applyBoardTheme(theme);
            window.chessGame.showSections([], ['boardThemeModal']);
        });
    });
    
    // Piece Style Selection
    document.querySelectorAll('.piece-style-option').forEach(option => {
        option.addEventListener('click', () => {
            const style = option.dataset.style;
            safeStorage.set('pieceStyle', style);
            window.chessGame.applyPieceStyle(style);
            window.chessGame.showSections([], ['pieceStyleModal']);
        });
    });
    
    // Close Board Theme Modal
    const closeBoardModal = document.getElementById('closeBoardModal');
    if (closeBoardModal) {
        closeBoardModal.addEventListener('click', () => {
            window.chessGame.showSections([], ['boardThemeModal']);
        });
    }
    
    // Close Piece Style Modal
    const closePieceModal = document.getElementById('closePieceModal');
    if (closePieceModal) {
        closePieceModal.addEventListener('click', () => {
            window.chessGame.showSections([], ['pieceStyleModal']);
        });
    }
    
    
    // Profile page is now navigated via sidebar — no close button needed
    
    
    // Logout from Profile Stats Modal
    const logoutFromStats = document.getElementById('logoutFromStats');
    if (logoutFromStats) {
        logoutFromStats.addEventListener('click', async (e) => {
            e.preventDefault();
            try {
                if (auth) {
                    document.getElementById('profileStatsModal').style.display = 'none';
                    await auth.signOut();
                    // UI reset handled by onAuthStateChanged(null) callback
                } else {
                    alert('Error: Authentication service not available.');
                }
            } catch (error) {
                console.error('❌ Logout error:', error);
                alert('Logout failed: ' + error.message);
            }
        });
    }
    
    // Profile Edit from Stats Page — show edit modal on top (don't close profile page)
    const profileEditFromStats = document.getElementById('profileEditFromStats');
    if (profileEditFromStats) {
        profileEditFromStats.addEventListener('click', () => {
            window.chessGame.showSections(['profileEditModal'], [], 'flex');
        });
    }
    
    // Profile Preferences from Stats Modal
    const profilePreferences = document.getElementById('profilePreferences');
    if (profilePreferences) {
        profilePreferences.addEventListener('click', () => {
            // Show board theme modal on top of profile page (don't close profile)
            window.chessGame.showSections(['boardThemeModal'], [], 'flex');
        });
    }
    
    // Profile Edit Modal Functions
    const profileEditModal = document.getElementById('profileEditModal');
    const profileNameInput = document.getElementById('profileNameInput');
    const closeProfileModal = document.getElementById('closeProfileModal');
    const cancelProfileEdit = document.getElementById('cancelProfileEdit');
    const saveProfileBtn = document.getElementById('saveProfileBtn');
    
    window.openProfileEditModal = () => {
        if (profileEditModal) {
            // Load current display name
            const currentName = safeStorage.get('displayName', '');
            if (profileNameInput) {
                profileNameInput.value = currentName;
            }
            profileEditModal.style.display = 'flex';
            // Focus on input
            setTimeout(() => {
                if (profileNameInput) profileNameInput.focus();
            }, 100);
        }
    };
    
    window.closeProfileEditModal = () => {
        if (profileEditModal) {
            profileEditModal.style.display = 'none';
        }
    };
    
    window.saveProfileName = () => {
        const newName = profileNameInput ? profileNameInput.value.trim() : '';
        
        if (!newName) {
            alert('Please enter a display name');
            return;
        }
        
        // Save to localStorage
        safeStorage.set('displayName', newName);
        
        // Update all displays
        const userDisplayName = document.getElementById('userDisplayName');
        const sidebarUserDisplayName = document.getElementById('sidebarUserDisplayName');
        const playerName = document.getElementById('playerName');
        const profileStatsName = document.getElementById('profileStatsName');
        
        const displayName = newName + (isAdmin ? ' 👑' : '');
        
        if (userDisplayName) userDisplayName.textContent = displayName;
        if (sidebarUserDisplayName) sidebarUserDisplayName.textContent = displayName;
        if (playerName) playerName.textContent = newName;
        if (profileStatsName) profileStatsName.textContent = displayName;
        
        // Close modal
        window.closeProfileEditModal();
        
        // Show success message
    };
    
    // Event listeners for modal
    if (closeProfileModal) {
        closeProfileModal.addEventListener('click', window.closeProfileEditModal);
    }
    
    if (cancelProfileEdit) {
        cancelProfileEdit.addEventListener('click', window.closeProfileEditModal);
    }
    
    if (saveProfileBtn) {
        saveProfileBtn.addEventListener('click', window.saveProfileName);
    }
    
    // Allow Enter key to save
    if (profileNameInput) {
        profileNameInput.addEventListener('keypress', (e) => {
            if (e.key === 'Enter') {
                window.saveProfileName();
            }
        });
    }
    
    // Close modal when clicking outside
    if (profileEditModal) {
        profileEditModal.addEventListener('click', (e) => {
            if (e.target === profileEditModal) {
                window.closeProfileEditModal();
            }
        });
    }
});

window.addEventListener('load', () => {
    initMobileSidebar();
    
    // Apply saved display name to all UI elements immediately (before auth)
    const savedName = safeStorage.get('displayName', '');
    if (savedName) {
        const playerNameEl = document.getElementById('playerName');
        const homeGreetingEl = document.getElementById('homeGreeting');
        const sidebarDisplayEl = document.getElementById('sidebarUserDisplayName');
        const profileStatsNameEl = document.getElementById('profileStatsName');
        if (playerNameEl) playerNameEl.textContent = savedName;
        if (homeGreetingEl) homeGreetingEl.textContent = 'Welcome back, ' + savedName;
        if (sidebarDisplayEl) {
            sidebarDisplayEl.textContent = savedName;
            // Show sidebar profile even without Firebase auth
            const sidebarProfile = document.getElementById('sidebarUserProfile');
            if (sidebarProfile) sidebarProfile.style.display = 'flex';
        }
        if (profileStatsNameEl) profileStatsNameEl.textContent = savedName;
    }
    
    try {
        chessGame = new ChessGame();
        
        // Load saved board and piece preferences immediately
        chessGame.loadPreferences();
        
        // Check for Tester reminder (monthly, only for returning players)
        chessGame.checkTesterReminder();
        
        const bootSplash = document.getElementById('bootSplash');
        if (bootSplash) bootSplash.remove();

    } catch (error) {
        const bootSplash = document.getElementById('bootSplash');
        if (bootSplash) bootSplash.remove();
        console.error('⚠️ Chess game initialization warning:', error);
        // Only show alert for critical errors that prevent the game from working
        if (error.message && error.message.includes('Critical')) {
            alert('Error loading chess game: ' + error.message);
        }
        // For non-critical errors (like sound files), the game will still work

}
});
