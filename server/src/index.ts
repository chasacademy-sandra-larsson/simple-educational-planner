import express, { Express, Request, Response, NextFunction } from 'express';
import cors from 'cors';
import dotenv from 'dotenv';

// Load environment variables
dotenv.config();

const app: Express = express();
const port = process.env.PORT || 3001;

// Middleware
app.use(cors({
    origin: process.env.ALLOWED_ORIGINS?.split(',') || 'http://localhost:3000',
    credentials: true,
}));
app.use(express.json());

// Health check endpoint
app.get('/health', (req: Request, res: Response) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Import routes
import authRoutes from './routes/auth';
import projectRoutes from './routes/projects';
import teacherRoutes from './routes/teachers';
import roomRoutes from './routes/rooms';
import serviceDistributionRoutes from './routes/service-distributions';
import termDatesRoutes from './routes/term-dates';
import scheduleRoutes from './routes/schedule';
import scheduleGeneratorRoutes from './routes/schedule-generator';
import skolverketRoutes from './routes/skolverket';
import assistantRoutes from './routes/assistant';

// API routes
// Skolverket proxy first (no auth required, public data)
app.use('/api/skolverket', skolverketRoutes);
// Auth routes
app.use('/api/auth', authRoutes);
app.use('/api/projects', projectRoutes);
app.use('/api', teacherRoutes);
app.use('/api', roomRoutes);
app.use('/api', serviceDistributionRoutes);
app.use('/api', termDatesRoutes);
app.use('/api', scheduleRoutes);
app.use('/api', scheduleGeneratorRoutes);
app.use('/api', assistantRoutes);

// Error handling middleware (fyra parametrar krävs för att Express ska
// behandla den som felhanterare, även om next inte används)
app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
    console.error(err.stack);
    res.status(500).json({ error: 'Something went wrong!' });
});

// Start server
import { recoverInterruptedJobs } from './solver/job-queue';

app.listen(port, () => {
    console.log(`⚡️ Server is running on port ${port}`);
    console.log(`🔗 Health check: http://localhost:${port}/health`);

    // Jobb som var queued/running när servern stängdes markeras som aborted,
    // så att schemaläggaren ser det och kan starta om dem (K5).
    recoverInterruptedJobs().catch((err) => {
        console.error('[JobQueue] Failed to recover interrupted jobs:', err);
    });
});

export default app;
