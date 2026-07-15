import express, { Response } from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { db } from './server/db';
import { signUp, login, requireAuth, AuthenticatedRequest } from './server/auth';
import { generateStorySection, handleTutorChat, evaluateComprehensionAnswer } from './server/gemini';
import { StorySection, ActiveSession } from './src/types';

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Body parsers
  app.use(express.json());

  // --- API ROUTES ---

  // Health check
  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', time: new Date().toISOString() });
  });

  // Auth: Sign Up
  app.post('/api/auth/signup', async (req, res) => {
    try {
      const { username, email, password, role, gradeLevel } = req.body;
      if (!username || !email || !password || !role) {
        return res.status(400).json({ error: 'Username, email, password, and role are required.' });
      }
      if (role === 'child' && !gradeLevel) {
        return res.status(400).json({ error: 'Grade level is required for children.' });
      }

      const result = await signUp(username, email, password, role, gradeLevel);
      res.status(201).json(result);
    } catch (error: any) {
      console.error('Signup error:', error.message);
      res.status(400).json({ error: error.message });
    }
  });

  // Auth: Login
  app.post('/api/auth/login', async (req, res) => {
    try {
      const { emailOrUsername, password } = req.body;
      if (!emailOrUsername || !password) {
        return res.status(400).json({ error: 'Username/Email and password are required.' });
      }

      const result = await login(emailOrUsername, password);
      res.json(result);
    } catch (error: any) {
      console.error('Login error:', error.message);
      res.status(401).json({ error: error.message });
    }
  });

  // Auth: Me & Stats
  app.get('/api/auth/me', requireAuth, (req: AuthenticatedRequest, res) => {
    if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

    const achievements = db.getAchievementsForUser(req.user.id);
    const stats = db.getDashboardStats(req.user.id);
    res.json({
      user: req.user,
      achievements,
      stats,
    });
  });

  // Stories: Start a story session
  app.post('/api/sessions/start', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
      const { theme, totalSections } = req.body;
      if (!theme) {
        return res.status(400).json({ error: 'Story theme or prompt is required.' });
      }

      const numSections = totalSections || 3;
      const grade = req.user.gradeLevel || '2nd';

      // Ensure they don't have multiple active sessions (archive any existing incomplete ones or resume it)
      const existing = db.getActiveSessionForUser(req.user.id);
      if (existing) {
        // Return existing active session so they can continue where they left off
        return res.json({ session: existing, resumed: true });
      }

      // Generate the first section of the story
      const firstSection: StorySection = await generateStorySection(
        theme,
        grade,
        0,
        numSections,
        []
      );

      // Create a new session
      const newSession: ActiveSession = {
        id: Math.random().toString(36).substring(2, 11),
        userId: req.user.id,
        storyTitle: theme.charAt(0).toUpperCase() + theme.slice(1),
        theme,
        gradeLevel: grade,
        difficulty: 2, // initial adaptive starting point
        currentSectionIndex: 0,
        sections: [firstSection],
        completed: false,
        score: 0,
        updatedAt: new Date().toISOString(),
      };

      db.createSession(newSession);

      // Add activity log
      db.createActivityLog({
        userId: req.user.id,
        type: 'story_started',
        storyTitle: newSession.storyTitle,
        details: { sectionIndex: 0 },
      });

      // Add vocabulary word to child's vocabulary history
      db.addVocabularyWord({
        userId: req.user.id,
        word: firstSection.vocabulary.word,
        explanation: firstSection.vocabulary.explanation,
        example: firstSection.vocabulary.example,
        storyTitle: newSession.storyTitle,
        mastered: false,
      });

      res.status(201).json({ session: newSession, resumed: false });
    } catch (error: any) {
      console.error('Error starting story session:', error);
      res.status(500).json({ error: 'Failed to start reading adventure.' });
    }
  });

  // Stories: Get currently active session
  app.get('/api/sessions/active', requireAuth, (req: AuthenticatedRequest, res) => {
    if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
    const session = db.getActiveSessionForUser(req.user.id);
    res.json({ session });
  });

  // Stories: Chat with Buddy (tutor memory)
  app.post('/api/sessions/chat', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
      const { sessionId, message, chatHistory } = req.body;
      if (!sessionId || !message) {
        return res.status(400).json({ error: 'Session ID and message are required.' });
      }

      const session = db.getSessionById(sessionId);
      if (!session || session.userId !== req.user.id) {
        return res.status(404).json({ error: 'Story session not found.' });
      }

      const currentSection = session.sections[session.currentSectionIndex];
      
      // Get tutor response using gemini memory helper
      const tutorResponse = await handleTutorChat(
        session.theme,
        session.gradeLevel,
        currentSection,
        chatHistory || [],
        message
      );

      res.json({ response: tutorResponse });
    } catch (error: any) {
      console.error('Error in tutor chat route:', error);
      res.status(500).json({ error: 'Buddy is taking a quick break. Please ask again in a moment.' });
    }
  });

  // Stories: Submit comprehension answer (with adaptive learning)
  app.post('/api/sessions/answer', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
      const { sessionId, answer } = req.body;
      if (!sessionId || !answer) {
        return res.status(400).json({ error: 'Session ID and answer are required.' });
      }

      const session = db.getSessionById(sessionId);
      if (!session || session.userId !== req.user.id || session.completed) {
        return res.status(404).json({ error: 'Story session not found or already completed.' });
      }

      const sectionIndex = session.currentSectionIndex;
      const currentSec = session.sections[sectionIndex];
      
      // Keep track of attempt count
      const attempts = (currentSec.question.attempts || 0) + 1;
      currentSec.question.attempts = attempts;

      // Evaluate the answer
      const evaluation = await evaluateComprehensionAnswer(
        currentSec.storyText,
        currentSec.question.question,
        answer,
        session.gradeLevel,
        attempts - 1
      );

      currentSec.question.answer = answer;
      currentSec.question.feedback = evaluation.feedback;
      currentSec.question.isCorrect = evaluation.isCorrect;

      if (!evaluation.isCorrect) {
        currentSec.question.hint = evaluation.hint;
        db.updateSession(session);
        
        // Log answer attempt (incorrect)
        db.createActivityLog({
          userId: req.user.id,
          type: 'question_answered',
          storyTitle: session.storyTitle,
          details: { sectionIndex, question: currentSec.question.question, isCorrect: false },
        });

        return res.json({
          isCorrect: false,
          feedback: evaluation.feedback,
          hint: evaluation.hint,
          session,
        });
      }

      // If correct:
      // Adaptive learning: If correct on first attempt, increase difficulty slightly (max 5)
      // If correct on later attempts, difficulty stays same or decreases slightly (min 1)
      if (attempts === 1) {
        session.difficulty = Math.min(5, session.difficulty + 1);
        session.score += 10;
      } else if (attempts > 2) {
        session.difficulty = Math.max(1, session.difficulty - 1);
        session.score += 5;
      } else {
        session.score += 8;
      }

      // Log correct answer
      db.createActivityLog({
        userId: req.user.id,
        type: 'question_answered',
        storyTitle: session.storyTitle,
        details: { sectionIndex, question: currentSec.question.question, isCorrect: true },
      });

      const totalSections = 3; // we use 3 parts per story for a perfect bite-sized experience

      if (sectionIndex + 1 < totalSections) {
        // Prepare next section
        const nextIndex = sectionIndex + 1;
        const nextSec = await generateStorySection(
          session.theme,
          session.gradeLevel,
          nextIndex,
          totalSections,
          session.sections
        );

        session.sections.push(nextSec);
        session.currentSectionIndex = nextIndex;
        db.updateSession(session);

        // Add the next vocabulary word to child's word bank
        db.addVocabularyWord({
          userId: req.user.id,
          word: nextSec.vocabulary.word,
          explanation: nextSec.vocabulary.explanation,
          example: nextSec.vocabulary.example,
          storyTitle: session.storyTitle,
          mastered: false,
        });

        // Log section entry
        db.createActivityLog({
          userId: req.user.id,
          type: 'story_started',
          storyTitle: session.storyTitle,
          details: { sectionIndex: nextIndex },
        });

        return res.json({
          isCorrect: true,
          feedback: evaluation.feedback,
          completed: false,
          session,
        });
      } else {
        // Complete the story session
        session.completed = true;
        db.updateSession(session);

        // Log story completion
        db.createActivityLog({
          userId: req.user.id,
          type: 'story_completed',
          storyTitle: session.storyTitle,
          details: { sectionIndex },
        });

        // Award Badges/Achievements
        const userAchievements = db.getAchievementsForUser(req.user.id);
        const completedStories = db.getCompletedSessionsForUser(req.user.id);
        const vocabWords = db.getVocabularyForUser(req.user.id);

        // Badge 1: Completed first story
        if (completedStories.length === 1) {
          db.awardAchievement(
            req.user.id,
            'first_story',
            'First Adventure Complete',
            'Successfully completed your very first reading adventure! Keep going!',
            'book'
          );
        }

        // Badge 2: Completed 3 stories
        if (completedStories.length === 3) {
          db.awardAchievement(
            req.user.id,
            'story_trio',
            'Adventures Trio',
            'Completed three reading journeys! You are a soaring reader!',
            'trophy'
          );
        }

        // Badge 3: Word Wizard (learned 5 vocabulary words)
        if (vocabWords.length >= 5) {
          db.awardAchievement(
            req.user.id,
            'vocab_wizard',
            'Vocabulary Wizard',
            'Learned five new amazing words and stored them in your word chest!',
            'wand'
          );
        }

        // Refresh stats
        const updatedAchievements = db.getAchievementsForUser(req.user.id);
        const updatedStats = db.getDashboardStats(req.user.id);

        return res.json({
          isCorrect: true,
          feedback: evaluation.feedback,
          completed: true,
          session,
          newAchievements: updatedAchievements.length > userAchievements.length,
          stats: updatedStats,
        });
      }
    } catch (error: any) {
      console.error('Error in comprehension answer submit:', error);
      res.status(500).json({ error: 'Failed to evaluate answer. Try again.' });
    }
  });

  // Stories: Get story history
  app.get('/api/sessions/history', requireAuth, (req: AuthenticatedRequest, res) => {
    if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
    const completed = db.getCompletedSessionsForUser(req.user.id);
    res.json({ history: completed });
  });

  // Vocabulary list
  app.get('/api/vocabulary', requireAuth, (req: AuthenticatedRequest, res) => {
    if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
    const vocabulary = db.getVocabularyForUser(req.user.id);
    res.json({ vocabulary });
  });

  // Vocabulary toggle mastery
  app.post('/api/vocabulary/mastered', requireAuth, (req: AuthenticatedRequest, res) => {
    if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
    const { vocabId, mastered } = req.body;
    if (!vocabId) {
      return res.status(400).json({ error: 'Vocabulary ID is required.' });
    }

    const vocabs = db.getVocabularyForUser(req.user.id);
    const item = vocabs.find((v) => v.id === vocabId);
    if (!item) {
      return res.status(404).json({ error: 'Vocabulary word not found.' });
    }

    item.mastered = !!mastered;
    db.updateVocabularyWord(item);

    // Log review
    db.createActivityLog({
      userId: req.user.id,
      type: mastered ? 'vocab_learned' : 'vocab_reviewed',
      storyTitle: item.storyTitle,
      details: { word: item.word },
    });

    res.json({ success: true, item });
  });

  // Parent: Search/Link Child & View Child progress
  app.get('/api/parent/child-data', requireAuth, (req: AuthenticatedRequest, res) => {
    if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
    if (req.user.role !== 'parent') {
      return res.status(403).json({ error: 'Access denied. Parent role required.' });
    }

    const { childUsername } = req.query;
    if (!childUsername) {
      return res.status(400).json({ error: 'Child username is required.' });
    }

    const childUser = db.getUserByUsername(String(childUsername));
    if (!childUser || childUser.role !== 'child') {
      return res.status(404).json({ error: 'Child user not found with that username.' });
    }

    // Load full data for child
    const stats = db.getDashboardStats(childUser.id);
    const readingHistory = db.getCompletedSessionsForUser(childUser.id);
    const vocabularyLearned = db.getVocabularyForUser(childUser.id);
    const achievements = db.getAchievementsForUser(childUser.id);
    const activityLogs = db.getActivityLogsForUser(childUser.id);

    res.json({
      child: {
        id: childUser.id,
        username: childUser.username,
        email: childUser.email,
        gradeLevel: childUser.gradeLevel,
        createdAt: childUser.createdAt,
      },
      stats,
      readingHistory,
      vocabularyLearned,
      achievements,
      activityLogs,
    });
  });

  // --- VITE DEV MIDDLEWARE / STATIC FILE SERVING ---

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Reading Companion Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal server boot error:', err);
});
