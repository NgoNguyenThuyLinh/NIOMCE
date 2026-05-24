const jwt = require('jsonwebtoken')
const bcrypt = require('bcryptjs')
const crypto = require('crypto')

const { env } = require('../config/config')
const { query, newId } = require('../config/query')
const { sendEmail } = require('./email.service')

const passwordResetStore = new Map()
const pendingSignupByToken = new Map()
const pendingSignupByEmail = new Map()

const SIGNUP_VERIFY_TTL_MS = 5 * 60 * 1000
const RESET_PASSWORD_TTL_MS = 10 * 60 * 1000
const STRONG_PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/

function isStrongPassword(password) {
    return STRONG_PASSWORD_REGEX.test(String(password || ''))
}

function normalizeEmail(email) {
    return String(email || '').trim().toLowerCase()
}

function normalizeName(name) {
    return String(name || '').trim()
}

function normalizePhone(phone) {
    const raw = String(phone || '').trim()
    if (!raw) return null
    return raw
}

function normalizeRoleKey(value) {
    if (value === undefined || value === null) return NaN

    const num = Number(value)
    if (Number.isFinite(num)) {
        const asInt = Math.trunc(num)
        if ([1, 2, 3].includes(asInt)) return asInt
    }

    const text = String(value).trim().toLowerCase()
    if (text === '1' || text === 'admin' || text === 'owner') return 1
    if (text === '2' || text === 'staff') return 2
    if (text === '3' || text === 'customer') return 3

    return NaN
}

function frontendUrl() {
    const raw = String(env.web?.frontendUrl || '').trim()
    if (!raw) return 'http://localhost:5173'
    if (/^https?:\/\//i.test(raw)) return raw
    return 'http://localhost:5173'
}

function signAuthToken(user) {
    return jwt.sign(
        {
            sub: String(user.id || user.userId),
            roleKey: user.roleKey,
            email: user.email,
            name: user.name,
        },
        env.auth.jwtSecret,
        { expiresIn: env.auth.jwtExpiresIn }
    )
}

function generateResetCode() {
    return String(Math.floor(100000 + Math.random() * 900000))
}

function generateOtpCode() {
    return String(Math.floor(100000 + Math.random() * 900000))
}

function generateVerifyToken() {
    return crypto.randomBytes(24).toString('hex')
}

async function ensurePendingSignupTable() {
    await query(`
        IF OBJECT_ID('dbo.PendingSignups', 'U') IS NULL
        BEGIN
            CREATE TABLE dbo.PendingSignups (
                VerifyToken NVARCHAR(100) NOT NULL PRIMARY KEY,
                VerifyCode NVARCHAR(10) NULL,
                Email NVARCHAR(255) NOT NULL,
                Name NVARCHAR(255) NOT NULL,
                Phone NVARCHAR(50) NULL,
                PasswordHash NVARCHAR(255) NOT NULL,
                ExpiresAt DATETIME2 NOT NULL,
                CreatedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
            );
            CREATE INDEX IX_PendingSignups_Email ON dbo.PendingSignups (Email);
        END
    `)

    await query(`
        IF COL_LENGTH('dbo.PendingSignups', 'VerifyCode') IS NULL
        BEGIN
            ALTER TABLE dbo.PendingSignups ADD VerifyCode NVARCHAR(10) NULL;
        END
    `)
}

async function cleanupExpiredSignups() {
    const now = Date.now()
    for (const [token, pending] of pendingSignupByToken.entries()) {
        if (now > Number(pending?.expiresAt || 0)) {
            pendingSignupByToken.delete(token)
            if (pending?.email) {
                const mappedToken = pendingSignupByEmail.get(pending.email)
                if (mappedToken === token) pendingSignupByEmail.delete(pending.email)
            }
        }
    }

    try {
        await ensurePendingSignupTable()
        await query(
            `DELETE FROM dbo.PendingSignups
             WHERE ExpiresAt < SYSUTCDATETIME()`
        )
    } catch (err) {
        console.warn('[auth] cleanupExpiredSignups failed:', err?.message || err)
    }
}

async function savePendingSignup({ verifyToken, verifyCode, name, email, phone, passwordHash, expiresAt }) {
    await ensurePendingSignupTable()
    await query(
        `INSERT INTO dbo.PendingSignups (VerifyToken, VerifyCode, Email, Name, Phone, PasswordHash, ExpiresAt)
         VALUES (@verifyToken, @verifyCode, @email, @name, @phone, @passwordHash, @expiresAt)`
        ,
        {
            verifyToken,
            verifyCode,
            email,
            name,
            phone,
            passwordHash,
            expiresAt: new Date(expiresAt),
        }
    )
}

async function deletePendingSignupByToken(token) {
    await ensurePendingSignupTable()
    await query(
        `DELETE FROM dbo.PendingSignups WHERE VerifyToken = @verifyToken`,
        { verifyToken: token }
    )
}

async function deletePendingSignupByEmail(email) {
    await ensurePendingSignupTable()
    await query(
        `DELETE FROM dbo.PendingSignups WHERE Email = @email`,
        { email }
    )
}

async function getPendingSignupByToken(token) {
    await ensurePendingSignupTable()
    const res = await query(
        `SELECT TOP 1 VerifyToken, VerifyCode, Email, Name, Phone, PasswordHash, ExpiresAt
         FROM dbo.PendingSignups
         WHERE VerifyToken = @verifyToken`,
        { verifyToken: token }
    )
    return res.recordset?.[0] || null
}

async function getPendingSignupByEmail(email) {
    await ensurePendingSignupTable()
    const res = await query(
        `SELECT TOP 1 VerifyToken, VerifyCode, Email, Name, Phone, PasswordHash, ExpiresAt
         FROM dbo.PendingSignups
         WHERE Email = @email`,
        { email }
    )
    return res.recordset?.[0] || null
}

async function getPendingSignupByEmailAndCode(email, code) {
    await ensurePendingSignupTable()
    const res = await query(
        `SELECT TOP 1 VerifyToken, VerifyCode, Email, Name, Phone, PasswordHash, ExpiresAt
         FROM dbo.PendingSignups
         WHERE Email = @email AND VerifyCode = @code`,
        { email, code }
    )
    return res.recordset?.[0] || null
}

function cleanupExpiredResets() {
    const now = Date.now()
    for (const [email, item] of passwordResetStore.entries()) {
        if (now > Number(item?.expiresAt || 0)) {
            passwordResetStore.delete(email)
        }
    }
}

async function findUserByEmail(email) {
    const normalized = normalizeEmail(email)
    if (!normalized) return null
    const result = await query(
        `SELECT TOP 1 UserId, Name, Email, Phone, PasswordHash, RoleKey, Status, CreatedAt
         FROM Users
         WHERE LOWER(LTRIM(RTRIM(ISNULL(Email, '')))) = @email`,
        { email: normalized }
    )
    return result?.recordset?.[0] || null
}

async function login({ email, password } = {}) {
    const e = normalizeEmail(email)
    const p = String(password || '')

    if (!e || !p) {
        const err = new Error('Missing email or password')
        err.statusCode = 400
        throw err
    }

    const row = await findUserByEmail(e)
    if (!row) {
        const err = new Error('Invalid email or password')
        err.statusCode = 401
        throw err
    }

    if (String(row.Status || '').trim().toUpperCase() === 'INACTIVE') {
        const err = new Error('This account is inactive')
        err.statusCode = 403
        throw err
    }

    const stored = String(row.PasswordHash || '')
    let ok = false
    if (stored.startsWith('$2a$') || stored.startsWith('$2b$') || stored.startsWith('$2y$')) {
        ok = await bcrypt.compare(p, stored)
    } else if (stored.startsWith('sha256:')) {
        const raw = `${row.UserId}:${p}`
        const hex = crypto.createHash('sha256').update(raw).digest('hex')
        ok = `sha256:${hex}` === stored
    } else {
        ok = p === stored
    }

    if (!ok) {
        const err = new Error('Invalid email or password')
        err.statusCode = 401
        throw err
    }

    const normalizedRoleKey = normalizeRoleKey(row.RoleKey)
    const user = {
        id: row.UserId,
        name: row.Name,
        email: row.Email,
        phone: row.Phone,
        roleKey: Number.isFinite(normalizedRoleKey) ? normalizedRoleKey : row.RoleKey,
        status: row.Status,
        createdAt: row.CreatedAt,
    }

    return { user, token: signAuthToken(user) }
}

async function signup({ name, email, password, phone } = {}) {
    const normalizedName = normalizeName(name)
    const normalizedEmail = normalizeEmail(email)
    const normalizedPhone = normalizePhone(phone)
    const rawPassword = String(password || '')

    if (!normalizedName || !normalizedEmail || !rawPassword) {
        const err = new Error('Missing name, email, or password')
        err.statusCode = 400
        throw err
    }

    if (!isStrongPassword(rawPassword)) {
        const err = new Error('Password must be at least 8 characters and include uppercase, lowercase, number, and special character')
        err.statusCode = 400
        throw err
    }

    await cleanupExpiredSignups()

    const existing = await findUserByEmail(normalizedEmail)
    if (existing) {
        const err = new Error('Email is already registered')
        err.statusCode = 409
        throw err
    }

    const oldToken = pendingSignupByEmail.get(normalizedEmail)
    if (oldToken) {
        pendingSignupByToken.delete(oldToken)
        pendingSignupByEmail.delete(normalizedEmail)
    }

    await deletePendingSignupByEmail(normalizedEmail)

    const passwordHash = await bcrypt.hash(rawPassword, 10)
    const verifyToken = generateVerifyToken()
    const verifyCode = generateOtpCode()
    const expiresAt = Date.now() + SIGNUP_VERIFY_TTL_MS

    pendingSignupByToken.set(verifyToken, {
        name: normalizedName,
        email: normalizedEmail,
        phone: normalizedPhone,
        passwordHash,
        verifyCode,
        expiresAt,
    })
    pendingSignupByEmail.set(normalizedEmail, verifyToken)

    await savePendingSignup({
        verifyToken,
        verifyCode,
        name: normalizedName,
        email: normalizedEmail,
        phone: normalizedPhone,
        passwordHash,
        expiresAt,
    })

    const mail = await sendEmail({
        to: normalizedEmail,
        subject: 'Verify your NIOM&CE account',
        text: `Hello ${normalizedName},\n\nYour verification code is: ${verifyCode}\nThis code expires in 5 minutes.\n\nIf you did not request this, please ignore this email.`,
        html: `
            <p>Hello <b>${normalizedName}</b>,</p>
            <p>Your verification code is:</p>
            <p style="font-size:22px;font-weight:700;letter-spacing:2px;">${verifyCode}</p>
            <p>This code expires in <b>5 minutes</b>.</p>
            <p>If you did not request this, you can ignore this email.</p>
        `,
    })

    if (!mail?.sent) {
        pendingSignupByToken.delete(verifyToken)
        pendingSignupByEmail.delete(normalizedEmail)
        await deletePendingSignupByToken(verifyToken)
        const err = new Error('Unable to send verification email')
        err.statusCode = 500
        throw err
    }

    return {
        requiresVerification: true,
        email: normalizedEmail,
        expiresInSeconds: Math.trunc(SIGNUP_VERIFY_TTL_MS / 1000),
    }
}

async function verifyEmail({ token, email, code } = {}) {
    const verifyToken = String(token || '').trim()
    const verifyEmail = normalizeEmail(email)
    const verifyCode = String(code || '').trim()

    if (!verifyToken && (!verifyEmail || !verifyCode)) {
        const err = new Error('Missing verification token or code')
        err.statusCode = 400
        throw err
    }

    await cleanupExpiredSignups()
    let pending = pendingSignupByToken.get(verifyToken)
    if (!pending) {
        const dbPending = await getPendingSignupByToken(verifyToken)
        if (dbPending) {
            pending = {
                verifyToken: dbPending.VerifyToken,
                verifyCode: dbPending.VerifyCode,
                name: dbPending.Name,
                email: dbPending.Email,
                phone: dbPending.Phone,
                passwordHash: dbPending.PasswordHash,
                expiresAt: dbPending.ExpiresAt ? new Date(dbPending.ExpiresAt).getTime() : 0,
            }
        }
    }
    if (!pending && verifyEmail && verifyCode) {
        const tokenForEmail = pendingSignupByEmail.get(verifyEmail)
        if (tokenForEmail) {
            const cached = pendingSignupByToken.get(tokenForEmail)
            if (cached && String(cached.verifyCode || '') === verifyCode) {
                pending = { ...cached, verifyToken: tokenForEmail }
            }
        }

        if (!pending) {
            const dbPending = await getPendingSignupByEmailAndCode(verifyEmail, verifyCode)
            if (dbPending) {
                pending = {
                    verifyToken: dbPending.VerifyToken,
                    verifyCode: dbPending.VerifyCode,
                    name: dbPending.Name,
                    email: dbPending.Email,
                    phone: dbPending.Phone,
                    passwordHash: dbPending.PasswordHash,
                    expiresAt: dbPending.ExpiresAt ? new Date(dbPending.ExpiresAt).getTime() : 0,
                }
            }
        }
    }
    if (!pending) {
        const err = new Error('Verification link is invalid or expired')
        err.statusCode = 400
        throw err
    }

    if (Date.now() > Number(pending.expiresAt || 0)) {
        const tokenToDelete = pending.verifyToken || verifyToken
        if (tokenToDelete) pendingSignupByToken.delete(tokenToDelete)
        if (pending.email) pendingSignupByEmail.delete(pending.email)
        if (tokenToDelete) {
            await deletePendingSignupByToken(tokenToDelete)
        } else if (pending.email) {
            await deletePendingSignupByEmail(pending.email)
        }
        const err = new Error('Verification link is invalid or expired')
        err.statusCode = 400
        throw err
    }

    const exists = await findUserByEmail(pending.email)
    if (exists) {
        const tokenToDelete = pending.verifyToken || verifyToken
        if (tokenToDelete) pendingSignupByToken.delete(tokenToDelete)
        if (pending.email) pendingSignupByEmail.delete(pending.email)
        if (tokenToDelete) {
            await deletePendingSignupByToken(tokenToDelete)
        } else if (pending.email) {
            await deletePendingSignupByEmail(pending.email)
        }
        const err = new Error('Email is already registered')
        err.statusCode = 409
        throw err
    }

    const userId = `USR-${newId()}`
    await query(
        `INSERT INTO Users (UserId, Name, Email, Phone, PasswordHash, RoleKey, Status, CreatedAt)
         VALUES (@userId, @name, @email, @phone, @passwordHash, @roleKey, @status, SYSUTCDATETIME())`,
        {
            userId,
            name: pending.name,
            email: pending.email,
            phone: pending.phone,
            passwordHash: pending.passwordHash,
            roleKey: 3,
            status: 'ACTIVE',
        }
    )

    const tokenToDelete = pending.verifyToken || verifyToken
    if (tokenToDelete) pendingSignupByToken.delete(tokenToDelete)
    if (pending.email) pendingSignupByEmail.delete(pending.email)
    if (tokenToDelete) {
        await deletePendingSignupByToken(tokenToDelete)
    } else if (pending.email) {
        await deletePendingSignupByEmail(pending.email)
    }

    return { verified: true }
}

async function resendSignupVerification({ email } = {}) {
    const normalizedEmail = normalizeEmail(email)
    if (!normalizedEmail) {
        const err = new Error('Missing email')
        err.statusCode = 400
        throw err
    }

    await cleanupExpiredSignups()

    const existing = await findUserByEmail(normalizedEmail)
    if (existing) {
        const err = new Error('Email is already registered')
        err.statusCode = 409
        throw err
    }

    let pendingData = null
    const oldToken = pendingSignupByEmail.get(normalizedEmail)
    if (oldToken) {
        const cached = pendingSignupByToken.get(oldToken)
        if (cached) {
            pendingData = {
                name: cached.name,
                email: cached.email,
                phone: cached.phone,
                passwordHash: cached.passwordHash,
            }
        }
    }

    if (!pendingData) {
        const dbPending = await getPendingSignupByEmail(normalizedEmail)
        if (dbPending) {
            pendingData = {
                name: dbPending.Name,
                email: dbPending.Email,
                phone: dbPending.Phone,
                passwordHash: dbPending.PasswordHash,
            }
        }
    }

    if (!pendingData || !pendingData.email || !pendingData.passwordHash) {
        const err = new Error('No pending signup found for this email')
        err.statusCode = 404
        throw err
    }

    if (oldToken) {
        pendingSignupByToken.delete(oldToken)
        pendingSignupByEmail.delete(normalizedEmail)
    }

    await deletePendingSignupByEmail(normalizedEmail)

    const verifyToken = generateVerifyToken()
    const verifyCode = generateOtpCode()
    const expiresAt = Date.now() + SIGNUP_VERIFY_TTL_MS

    pendingSignupByToken.set(verifyToken, {
        name: pendingData.name,
        email: pendingData.email,
        phone: pendingData.phone,
        passwordHash: pendingData.passwordHash,
        verifyCode,
        expiresAt,
    })
    pendingSignupByEmail.set(normalizedEmail, verifyToken)

    await savePendingSignup({
        verifyToken,
        verifyCode,
        name: pendingData.name,
        email: pendingData.email,
        phone: pendingData.phone,
        passwordHash: pendingData.passwordHash,
        expiresAt,
    })

    const mail = await sendEmail({
        to: normalizedEmail,
        subject: 'Your NIOM&CE verification code',
        text: `Your verification code is: ${verifyCode}\nThis code expires in 5 minutes.`,
        html: `
            <p>Your verification code is:</p>
            <p style="font-size:22px;font-weight:700;letter-spacing:2px;">${verifyCode}</p>
            <p>This code expires in <b>5 minutes</b>.</p>
        `,
    })

    if (!mail?.sent) {
        pendingSignupByToken.delete(verifyToken)
        pendingSignupByEmail.delete(normalizedEmail)
        await deletePendingSignupByToken(verifyToken)
        const err = new Error('Unable to send verification email')
        err.statusCode = 500
        throw err
    }

    return {
        sent: true,
        expiresInSeconds: Math.trunc(SIGNUP_VERIFY_TTL_MS / 1000),
    }
}

async function forgotPassword({ email } = {}) {
    cleanupExpiredResets()

    const normalizedEmail = normalizeEmail(email)
    if (!normalizedEmail) {
        const err = new Error('Missing email')
        err.statusCode = 400
        throw err
    }

    const row = await findUserByEmail(normalizedEmail)
    if (!row) {
        return { sent: true, expiresInSeconds: Math.trunc(RESET_PASSWORD_TTL_MS / 1000) }
    }

    const code = generateResetCode()
    const expiresAt = Date.now() + RESET_PASSWORD_TTL_MS
    passwordResetStore.set(normalizedEmail, {
        userId: row.UserId,
        code,
        expiresAt,
    })

    const mail = await sendEmail({
        to: normalizedEmail,
        subject: 'Reset your NIOM&CE password',
        text: `Your password reset code is: ${code}\nThis code expires in 10 minutes.`,
        html: `
            <p>Your password reset code is:</p>
            <p style="font-size:20px;font-weight:700;letter-spacing:2px;">${code}</p>
            <p>This code expires in <b>10 minutes</b>.</p>
        `,
    })

    if (!mail?.sent) {
        passwordResetStore.delete(normalizedEmail)
        const err = new Error('Unable to send reset password email')
        err.statusCode = 500
        throw err
    }

    return {
        sent: true,
        expiresInSeconds: Math.trunc(RESET_PASSWORD_TTL_MS / 1000),
    }
}

async function resetPassword({ email, code, newPassword } = {}) {
    cleanupExpiredResets()

    const normalizedEmail = normalizeEmail(email)
    const otp = String(code || '').trim()
    const next = String(newPassword || '')

    if (!normalizedEmail || !otp || !next) {
        const err = new Error('Missing email, code or newPassword')
        err.statusCode = 400
        throw err
    }

    if (!isStrongPassword(next)) {
        const err = new Error('New password must be at least 8 characters and include uppercase, lowercase, number, and special character')
        err.statusCode = 400
        throw err
    }

    const resetData = passwordResetStore.get(normalizedEmail)
    if (!resetData || Date.now() > Number(resetData.expiresAt || 0) || String(resetData.code) !== otp) {
        if (resetData && Date.now() > Number(resetData.expiresAt || 0)) {
            passwordResetStore.delete(normalizedEmail)
        }
        const err = new Error('Verification code is invalid or expired')
        err.statusCode = 400
        throw err
    }

    const hashed = await bcrypt.hash(next, 10)
    await query('UPDATE Users SET PasswordHash = @h WHERE UserId = @userId', {
        h: hashed,
        userId: resetData.userId,
    })

    passwordResetStore.delete(normalizedEmail)
    return { updated: 1 }
}

async function quickLogin() {
    const err = new Error('Quick login is removed. Please use real login.')
    err.statusCode = 410
    throw err
}

module.exports = {
    quickLogin,
    login,
    signup,
    verifyEmail,
    resendSignupVerification,
    forgotPassword,
    resetPassword,
}

