// Vercel Serverless Function: Gemini 손금·관상 분석 프록시
// 환경 변수 설정 필요:
// - GEMINI_API_KEY (필수): Google AI Studio에서 발급한 Gemini API 키
// - GEMINI_MODEL (선택): 기본값 'gemini-3-flash-preview'
// - RATE_LIMIT_PER_DAY (선택): IP당 일일 무료 분석 횟수, 기본값 5

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_BASE64_LENGTH = 3_500_000; // 이미지당 약 2.5MB
const DAY_MS = 24 * 60 * 60 * 1000;

// 서버리스 인스턴스 내 경량 IP Rate Limit 저장소
// (참고: 콜드 스타트 시 초기화되므로, 엄격한 영구 제한이 필요하면 Upstash Redis 등을 연동하세요.)
const rateLimitStore = new Map();

function getClientIp(req) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.length > 0) {
        return forwarded.split(',')[0].trim();
    }
    return req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown';
}

function getDailyLimit() {
    const parsed = Number.parseInt(process.env.RATE_LIMIT_PER_DAY || '5', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 5;
}

function checkRateLimit(ip, limit) {
    const now = Date.now();
    // 주기적으로 만료된 항목 정리
    if (rateLimitStore.size > 1000) {
        for (const [key, entry] of rateLimitStore.entries()) {
            if (now >= entry.resetAt) rateLimitStore.delete(key);
        }
    }

    let entry = rateLimitStore.get(ip);
    if (!entry || now >= entry.resetAt) {
        entry = { count: 0, resetAt: now + DAY_MS };
    }

    if (entry.count >= limit) {
        return { allowed: false, remaining: 0, resetAt: entry.resetAt };
    }

    entry.count += 1;
    rateLimitStore.set(ip, entry);
    return {
        allowed: true,
        remaining: Math.max(0, limit - entry.count),
        resetAt: entry.resetAt
    };
}

function validateImage(img, label) {
    if (!img) return null;
    if (typeof img !== 'object' || typeof img.base64 !== 'string' || typeof img.mimeType !== 'string') {
        return `${label} 이미지 형식이 올바르지 않습니다.`;
    }
    if (!ALLOWED_MIME_TYPES.has(img.mimeType)) {
        return `${label} 이미지는 JPEG, PNG, WebP 형식만 지원합니다.`;
    }
    if (img.base64.length === 0 || img.base64.length > MAX_BASE64_LENGTH) {
        return `${label} 이미지 용량이 너무 큽니다. 더 작은 사진으로 다시 시도해 주세요.`;
    }
    return null;
}

function buildPrompt(hasLeft, hasRight) {
    let promptText = `당신은 친절하고 통찰력 있는 손금(수상) 전문가입니다. 아래에 제공된 손바닥 사진을 자세히 관찰하고 한국어로 재미있고 따뜻하게 손금을 풀이해 주세요.\n`;
    if (hasLeft && hasRight) {
        promptText += `첫 번째 사진은 왼손(타고난 기질, 선천운)이고, 두 번째 사진은 오른손(살아가며 만들어가는 현재와 미래, 후천운)입니다. 두 손의 공통점과 차이점을 비교하며 설명해 주세요.\n`;
    } else if (hasLeft) {
        promptText += `제공된 사진은 왼손(타고난 기질, 선천운)입니다.\n`;
    } else {
        promptText += `제공된 사진은 오른손(살아가며 만들어가는 현재와 미래, 후천운)입니다.\n`;
    }
    promptText += `반드시 다음 JSON 스키마에 맞춰 응답해 주세요. 각 항목은 너무 짧지 않게 2~4문장으로 구체적이고 긍정적으로 작성하세요.`;
    return promptText;
}

// 관상 프롬프트 (index.html의 buildFaceRequest와 동일하게 유지)
function buildFacePrompt() {
    return (
        `당신은 친절하고 통찰력 있는 관상 전문가입니다. 아래에 제공된 얼굴 사진을 자세히 관찰하고 전통 관상학의 관점에서 한국어로 재미있고 따뜻하게 풀이해 주세요.\n` +
        `이마, 눈과 눈썹, 코, 입과 턱의 모양과 전체적인 조화를 살펴 설명해 주세요.\n` +
        `사진은 거울처럼 반전되지 않은 실제 방향입니다. 따라서 사진의 오른편이 본인의 왼쪽 얼굴이고, 사진의 왼편이 본인의 오른쪽 얼굴입니다. 왼쪽과 오른쪽은 반드시 본인 기준으로 표기하고, 양쪽 눈과 눈썹에 차이가 보이면 구분해 설명해 주세요.\n` +
        `외모를 평가하거나 깎아내리지 말고, 인물의 신원·나이·인종·건강 상태를 추측하지 마세요.\n` +
        `얼굴이 없거나 잘 보이지 않는 사진이면 지어내지 말고, 각 항목에 정면 얼굴 사진으로 다시 시도해 달라고 안내해 주세요.\n` +
        `반드시 다음 JSON 스키마에 맞춰 응답해 주세요. 각 항목은 너무 짧지 않게 2~4문장으로 구체적이고 긍정적으로 작성하세요.`
    );
}

const PALM_SCHEMA = {
    type: 'OBJECT',
    properties: {
        overall: { type: 'STRING', description: '전체적인 손 모양과 인상' },
        lifeLine: { type: 'STRING', description: '생명선 분석' },
        headLine: { type: 'STRING', description: '두뇌선 분석' },
        heartLine: { type: 'STRING', description: '감정선 분석' },
        fateLine: { type: 'STRING', description: '운명선 분석' },
        summary: { type: 'STRING', description: '총평' },
        advice: { type: 'STRING', description: '짧은 한 줄 조언' }
    },
    required: ['overall', 'lifeLine', 'headLine', 'heartLine', 'fateLine', 'summary', 'advice']
};

const FACE_SCHEMA = {
    type: 'OBJECT',
    properties: {
        overall: { type: 'STRING', description: '얼굴형과 전체적인 인상' },
        forehead: { type: 'STRING', description: '이마 관상 (초년운, 지혜)' },
        eyes: { type: 'STRING', description: '눈과 눈썹 관상 (성품, 대인관계)' },
        nose: { type: 'STRING', description: '코 관상 (재물운, 추진력)' },
        mouth: { type: 'STRING', description: '입과 턱 관상 (말년운, 표현력)' },
        summary: { type: 'STRING', description: '총평' },
        advice: { type: 'STRING', description: '짧은 한 줄 조언' }
    },
    required: ['overall', 'forehead', 'eyes', 'nose', 'mouth', 'summary', 'advice']
};

module.exports = async function handler(req, res) {
    // 기본 보안 헤더
    res.setHeader('Cache-Control', 'no-store');

    if (req.method === 'OPTIONS') {
        res.setHeader('Allow', 'POST, OPTIONS');
        return res.status(204).end();
    }

    if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST, OPTIONS');
        return res.status(405).json({ error: 'METHOD_NOT_ALLOWED', message: 'POST 요청만 허용됩니다.' });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
        return res.status(503).json({
            error: 'MISSING_API_KEY',
            message: '서버에 무료 분석용 API 키가 아직 설정되지 않았습니다. 본인 API 키를 입력해 이용해 주세요.'
        });
    }

    let body = req.body;
    if (typeof body === 'string') {
        try {
            body = JSON.parse(body);
        } catch {
            return res.status(400).json({ error: 'INVALID_JSON', message: '요청 본문이 올바른 JSON이 아닙니다.' });
        }
    }

    const left = body?.left || null;
    const right = body?.right || null;

    const face = body?.face || null;
    const isFace = body?.type === 'face';

    if (isFace && !face) {
        return res.status(400).json({ error: 'MISSING_IMAGE', message: '얼굴 사진을 올려주세요.' });
    }
    if (!isFace && !left && !right) {
        return res.status(400).json({ error: 'MISSING_IMAGE', message: '왼손 또는 오른손 사진을 최소 1장 올려주세요.' });
    }

    const validationError = isFace
        ? validateImage(face, '얼굴')
        : validateImage(left, '왼손') || validateImage(right, '오른손');
    if (validationError) {
        return res.status(400).json({ error: 'INVALID_IMAGE', message: validationError });
    }

    // IP 기반 일일 무료 횟수 제한 체크
    const limit = getDailyLimit();
    const clientIp = getClientIp(req);
    const rate = checkRateLimit(clientIp, limit);

    res.setHeader('X-RateLimit-Limit', String(limit));
    res.setHeader('X-RateLimit-Remaining', String(rate.remaining));

    if (!rate.allowed) {
        return res.status(429).json({
            error: 'RATE_LIMIT_EXCEEDED',
            message: `오늘의 무료 분석 횟수(${limit}회)를 모두 사용했습니다. 내일 다시 이용하거나 본인 Gemini API 키를 입력해 계속 분석해 보세요.`,
            remaining: 0,
            limit
        });
    }

    const images = isFace ? [face] : [left, right].filter(Boolean);
    const parts = [
        { text: isFace ? buildFacePrompt() : buildPrompt(Boolean(left), Boolean(right)) },
        ...images.map((img) => ({ inlineData: { mimeType: img.mimeType, data: img.base64 } }))
    ];

    const model = process.env.GEMINI_MODEL || 'gemini-3-flash-preview';
    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const payload = {
        contents: [{ role: 'user', parts }],
        generationConfig: {
            responseMimeType: 'application/json',
            responseSchema: isFace ? FACE_SCHEMA : PALM_SCHEMA
        }
    };

    try {
        const upstreamRes = await fetch(apiUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        if (upstreamRes.status === 429) {
            return res.status(429).json({
                error: 'UPSTREAM_QUOTA',
                message: '현재 무료 분석 요청이 몰려 잠시 한도를 초과했습니다. 잠시 후 다시 시도하거나 본인 Gemini API 키로 바로 분석해 보세요.',
                remaining: rate.remaining,
                limit
            });
        }

        if (!upstreamRes.ok) {
            const errText = await upstreamRes.text().catch(() => '');
            console.error('Gemini API error:', upstreamRes.status, errText.slice(0, 500));
            return res.status(502).json({
                error: 'UPSTREAM_ERROR',
                message: 'AI 분석 서버 응답 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.'
            });
        }

        const result = await upstreamRes.json();
        const rawText = result?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!rawText) {
            return res.status(502).json({
                error: 'EMPTY_RESPONSE',
                message: 'AI로부터 분석 결과를 받지 못했습니다. 사진이 선명한지 확인 후 다시 시도해 주세요.'
            });
        }

        const parsed = JSON.parse(rawText);
        return res.status(200).json({
            data: parsed,
            remaining: rate.remaining,
            limit
        });
    } catch (error) {
        console.error('Proxy handler error:', error);
        return res.status(500).json({
            error: 'INTERNAL_ERROR',
            message: '분석 처리 중 일시적인 오류가 발생했습니다. 다시 시도해 주세요.'
        });
    }
};
