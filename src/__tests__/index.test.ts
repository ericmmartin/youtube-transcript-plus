import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import nock from 'nock';

import { YoutubeTranscript, fetchTranscript, listLanguages } from '../index';
import {
  YoutubeTranscriptInvalidVideoIdError,
  YoutubeTranscriptInvalidLangError,
  YoutubeTranscriptDisabledError,
  YoutubeTranscriptNotAvailableLanguageError,
  YoutubeTranscriptTooManyRequestError,
  YoutubeTranscriptNotAvailableError,
  YoutubeTranscriptVideoUnavailableError,
} from '../errors';
import { retrieveVideoId } from '../utils';
import { CacheStrategy, InnertubePlayerResponse, TranscriptResult } from '../types';

const fixturesDir = path.join(process.cwd(), 'src', '__tests__', 'fixtures');

const VIDEO_ID = 'TESTVIDEOID';
const API_KEY = 'test-key';

const loadFixture = (name: string): string => fs.readFileSync(path.join(fixturesDir, name), 'utf8');
const loadJsonFixture = (name: string): unknown => JSON.parse(loadFixture(name));

const mockWatchPage = (protocol = 'https', body?: string) =>
  nock(`${protocol}://www.youtube.com`)
    .get('/watch')
    .query({ v: VIDEO_ID })
    .reply(200, body ?? loadFixture('watch.html'));

const mockPlayer = (body: unknown, protocol = 'https') =>
  nock(`${protocol}://www.youtube.com`)
    .post('/youtubei/v1/player')
    .query({ key: API_KEY })
    .reply(200, body);

const mockTranscript = (protocol = 'https', fixture = 'transcript.xml') =>
  nock(`${protocol}://www.youtube.com`)
    .get('/api/timedtext')
    .query({ lang: 'en', v: VIDEO_ID })
    .reply(200, loadFixture(fixture));

const originalFetch = global.fetch;

beforeAll(() => {
  if (!global.fetch) {
    throw new Error('global fetch is not available in this test environment');
  }
  nock.disableNetConnect();
});

afterEach(() => {
  nock.cleanAll();
  vi.restoreAllMocks();
});

afterAll(() => {
  nock.enableNetConnect();
  global.fetch = originalFetch;
});

describe('YoutubeTranscript', () => {
  it('should fetch transcript successfully', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));
    mockTranscript();

    const transcriptFetcher = new YoutubeTranscript();
    const transcript = await transcriptFetcher.fetchTranscript(VIDEO_ID);

    expect(transcript).toEqual([
      { text: 'Hello world', duration: 1.5, offset: 0, lang: 'en' },
      { text: 'Second line', duration: 2.0, offset: 1.5, lang: 'en' },
    ]);
  });

  it('should use a top-level caption tracklist when captions is missing', async () => {
    const { captions, ...rest } = loadJsonFixture('player-success.json') as InnertubePlayerResponse;
    mockWatchPage();
    mockPlayer({ ...rest, ...captions });
    mockTranscript();

    const transcriptFetcher = new YoutubeTranscript();
    const transcript = await transcriptFetcher.fetchTranscript(VIDEO_ID);

    expect(transcript[0]).toEqual({ text: 'Hello world', duration: 1.5, offset: 0, lang: 'en' });
  });

  it('should decode XML entities in transcript text', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));
    mockTranscript('https', 'transcript-entities.xml');

    const transcriptFetcher = new YoutubeTranscript();
    const transcript = await transcriptFetcher.fetchTranscript(VIDEO_ID);

    expect(transcript).toEqual([
      { text: 'rock & roll', duration: 1.5, offset: 0, lang: 'en' },
      { text: 'it\'s a "test"', duration: 2.0, offset: 1.5, lang: 'en' },
    ]);
  });

  it('should throw YoutubeTranscriptInvalidVideoIdError when video is invalid', async () => {
    const transcriptFetcher = new YoutubeTranscript();
    const videoId = 'invalidVideoId';
    await expect(transcriptFetcher.fetchTranscript(videoId)).rejects.toThrow(
      YoutubeTranscriptInvalidVideoIdError,
    );
  });

  it('should throw YoutubeTranscriptDisabledError when transcript is disabled', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-disabled.json'));

    const transcriptFetcher = new YoutubeTranscript();
    await expect(transcriptFetcher.fetchTranscript(VIDEO_ID)).rejects.toThrow(
      YoutubeTranscriptDisabledError,
    );
  });

  it('should throw YoutubeTranscriptNotAvailableLanguageError when transcript is not available in the specified language', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));

    const transcriptFetcher = new YoutubeTranscript({ lang: 'fr' });
    await expect(transcriptFetcher.fetchTranscript(VIDEO_ID)).rejects.toThrow(
      YoutubeTranscriptNotAvailableLanguageError,
    );
  });

  it('should construct URLs with HTTP when disableHttps is true', async () => {
    mockWatchPage('http');
    mockPlayer(loadJsonFixture('player-success.json'), 'http');
    mockTranscript('http');

    const transcriptFetcher = new YoutubeTranscript({ disableHttps: true });
    const transcript = await transcriptFetcher.fetchTranscript(VIDEO_ID);

    expect(transcript.length).toBeGreaterThan(0);
    expect(nock.isDone()).toBe(true);
  });

  it('should use custom playerFetch when provided', async () => {
    const mockPlayerFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          captions: {
            playerCaptionsTracklistRenderer: {
              captionTracks: [{ baseUrl: 'https://example.com/transcript', languageCode: 'en' }],
            },
          },
          playabilityStatus: { status: 'OK' },
        }),
    });

    const mockVideoFetch = vi.fn().mockResolvedValue({
      ok: true,
      text: () => Promise.resolve('{"INNERTUBE_API_KEY":"test-key"}'),
    });

    const mockTranscriptFetch = vi.fn().mockResolvedValue({
      ok: true,
      text: () => Promise.resolve('<text start="0" dur="1.5">Hello world</text>'),
    });

    const transcriptFetcher = new YoutubeTranscript({
      playerFetch: mockPlayerFetch,
      videoFetch: mockVideoFetch,
      transcriptFetch: mockTranscriptFetch,
    });

    const result = await transcriptFetcher.fetchTranscript('dQw4w9WgXcQ');

    expect(mockPlayerFetch).toHaveBeenCalledWith({
      url: expect.stringContaining('youtubei/v1/player'),
      method: 'POST',
      lang: undefined,
      userAgent: expect.any(String),
      headers: { 'Content-Type': 'application/json' },
      body: expect.stringContaining('"videoId":"dQw4w9WgXcQ"'),
    });
    expect(result).toEqual([{ text: 'Hello world', duration: 1.5, offset: 0, lang: 'en' }]);
  });

  it('should use custom videoFetch and transcriptFetch when provided', async () => {
    const mockVideoFetch = vi.fn().mockResolvedValue({
      ok: true,
      text: () => Promise.resolve('{"INNERTUBE_API_KEY":"custom-key"}'),
    });

    const mockTranscriptFetch = vi.fn().mockResolvedValue({
      ok: true,
      text: () => Promise.resolve('<text start="0" dur="2.0">Custom transcript</text>'),
    });

    nock('https://www.youtube.com')
      .post('/youtubei/v1/player')
      .query({ key: 'custom-key' })
      .reply(200, {
        captions: {
          playerCaptionsTracklistRenderer: {
            captionTracks: [{ baseUrl: 'https://example.com/transcript', languageCode: 'fr' }],
          },
        },
        playabilityStatus: { status: 'OK' },
      });

    const transcriptFetcher = new YoutubeTranscript({
      videoFetch: mockVideoFetch,
      transcriptFetch: mockTranscriptFetch,
      lang: 'fr',
      userAgent: 'CustomAgent/1.0',
    });

    const result = await transcriptFetcher.fetchTranscript('dQw4w9WgXcQ');

    expect(mockVideoFetch).toHaveBeenCalledWith({
      url: expect.stringContaining('youtube.com/watch'),
      lang: 'fr',
      userAgent: 'CustomAgent/1.0',
    });
    expect(mockTranscriptFetch).toHaveBeenCalledWith({
      url: expect.stringContaining('example.com/transcript'),
      lang: 'fr',
      userAgent: 'CustomAgent/1.0',
    });
    expect(result).toEqual([{ text: 'Custom transcript', duration: 2.0, offset: 0, lang: 'fr' }]);
  });

  it('should work via static fetchTranscript method', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));
    mockTranscript();

    const transcript = await YoutubeTranscript.fetchTranscript(VIDEO_ID);
    expect(transcript).toEqual([
      { text: 'Hello world', duration: 1.5, offset: 0, lang: 'en' },
      { text: 'Second line', duration: 2.0, offset: 1.5, lang: 'en' },
    ]);
  });

  it('should work via convenience fetchTranscript export', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));
    mockTranscript();

    const transcript = await fetchTranscript(VIDEO_ID);
    expect(transcript).toEqual([
      { text: 'Hello world', duration: 1.5, offset: 0, lang: 'en' },
      { text: 'Second line', duration: 2.0, offset: 1.5, lang: 'en' },
    ]);
  });
});

describe('retrieveVideoId', () => {
  it('should return the video ID from a valid YouTube URL', () => {
    const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    expect(retrieveVideoId(url)).toBe('dQw4w9WgXcQ');
  });

  it('should return the video ID from a short YouTube URL', () => {
    const url = 'https://youtu.be/dQw4w9WgXcQ';
    expect(retrieveVideoId(url)).toBe('dQw4w9WgXcQ');
  });

  it('should return the video ID from an embedded YouTube URL', () => {
    const url = 'https://www.youtube.com/embed/dQw4w9WgXcQ';
    expect(retrieveVideoId(url)).toBe('dQw4w9WgXcQ');
  });

  it('should return the video ID from a live YouTube URL', () => {
    const url = 'https://www.youtube.com/live/dQw4w9WgXcQ';
    expect(retrieveVideoId(url)).toBe('dQw4w9WgXcQ');
  });

  it('should return the video ID from a YouTube Shorts URL', () => {
    const url = 'https://youtube.com/shorts/dQw4w9WgXcQ';
    expect(retrieveVideoId(url)).toBe('dQw4w9WgXcQ');
  });

  it('should throw an error for an invalid YouTube URL', () => {
    const url = 'https://www.youtube.com/watch?v=invalid';
    expect(() => retrieveVideoId(url)).toThrow(YoutubeTranscriptInvalidVideoIdError);
  });

  it('should throw an error for a non-YouTube URL', () => {
    const url = 'https://www.google.com';
    expect(() => retrieveVideoId(url)).toThrow(YoutubeTranscriptInvalidVideoIdError);
  });

  it('should reject 11-character strings with special characters', () => {
    expect(() => retrieveVideoId('../.././../.')).toThrow(YoutubeTranscriptInvalidVideoIdError);
    expect(() => retrieveVideoId('hello world')).toThrow(YoutubeTranscriptInvalidVideoIdError);
  });
});

describe('YoutubeTranscript Error Handling', () => {
  it('should throw YoutubeTranscriptInvalidLangError when lang contains invalid characters', async () => {
    const transcriptFetcher = new YoutubeTranscript({ lang: 'en;drop' });
    await expect(transcriptFetcher.fetchTranscript(VIDEO_ID)).rejects.toThrow(
      YoutubeTranscriptInvalidLangError,
    );
  });

  it('should throw YoutubeTranscriptTooManyRequestError when too many requests are made', async () => {
    mockWatchPage('https', loadFixture('watch-recaptcha.html'));

    const transcriptFetcher = new YoutubeTranscript();
    await expect(transcriptFetcher.fetchTranscript(VIDEO_ID)).rejects.toThrow(
      YoutubeTranscriptTooManyRequestError,
    );
  });

  it('should throw YoutubeTranscriptNotAvailableError when no transcript is available', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-not-available.json'));

    const transcriptFetcher = new YoutubeTranscript();
    await expect(transcriptFetcher.fetchTranscript(VIDEO_ID)).rejects.toThrow(
      YoutubeTranscriptNotAvailableError,
    );
  });

  it('should throw YoutubeTranscriptTooManyRequestError on a bot check', async () => {
    mockWatchPage();
    mockPlayer({
      playabilityStatus: {
        status: 'LOGIN_REQUIRED',
        reason: 'Sign in to confirm you\u2019re not a bot',
      },
    });

    const transcriptFetcher = new YoutubeTranscript();
    await expect(transcriptFetcher.fetchTranscript(VIDEO_ID)).rejects.toThrow(
      YoutubeTranscriptTooManyRequestError,
    );
  });

  it('should not take "both" for a bot check', async () => {
    mockWatchPage();
    mockPlayer({
      playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Both accounts must sign in' },
    });

    const transcriptFetcher = new YoutubeTranscript();
    await expect(transcriptFetcher.fetchTranscript(VIDEO_ID)).rejects.toThrow(
      YoutubeTranscriptNotAvailableError,
    );
  });

  it('should keep YoutubeTranscriptNotAvailableError on an age check', async () => {
    mockWatchPage();
    mockPlayer({
      playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm your age' },
    });

    const transcriptFetcher = new YoutubeTranscript();
    await expect(transcriptFetcher.fetchTranscript(VIDEO_ID)).rejects.toThrow(
      YoutubeTranscriptNotAvailableError,
    );
  });

  it('should throw YoutubeTranscriptVideoUnavailableError when watch page returns non-OK', async () => {
    nock('https://www.youtube.com').get('/watch').query({ v: VIDEO_ID }).reply(404);

    const transcriptFetcher = new YoutubeTranscript();
    await expect(transcriptFetcher.fetchTranscript(VIDEO_ID)).rejects.toThrow(
      YoutubeTranscriptVideoUnavailableError,
    );
  });

  it('should throw YoutubeTranscriptVideoUnavailableError when player endpoint returns non-OK', async () => {
    mockWatchPage();
    nock('https://www.youtube.com').post('/youtubei/v1/player').query({ key: API_KEY }).reply(500);

    const transcriptFetcher = new YoutubeTranscript();
    await expect(transcriptFetcher.fetchTranscript(VIDEO_ID)).rejects.toThrow(
      YoutubeTranscriptVideoUnavailableError,
    );
  });

  it('should throw YoutubeTranscriptTooManyRequestError when watch page returns 429', async () => {
    nock('https://www.youtube.com').get('/watch').query({ v: VIDEO_ID }).reply(429);

    const transcriptFetcher = new YoutubeTranscript();
    await expect(transcriptFetcher.fetchTranscript(VIDEO_ID)).rejects.toThrow(
      YoutubeTranscriptTooManyRequestError,
    );
  });

  it('should throw YoutubeTranscriptTooManyRequestError when player endpoint returns 429', async () => {
    mockWatchPage();
    nock('https://www.youtube.com').post('/youtubei/v1/player').query({ key: API_KEY }).reply(429);

    const transcriptFetcher = new YoutubeTranscript();
    await expect(transcriptFetcher.fetchTranscript(VIDEO_ID)).rejects.toThrow(
      YoutubeTranscriptTooManyRequestError,
    );
  });

  it('should throw YoutubeTranscriptTooManyRequestError when transcript fetch returns 429', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));
    nock('https://www.youtube.com')
      .get('/api/timedtext')
      .query({ lang: 'en', v: VIDEO_ID })
      .reply(429);

    const transcriptFetcher = new YoutubeTranscript();
    await expect(transcriptFetcher.fetchTranscript(VIDEO_ID)).rejects.toThrow(
      YoutubeTranscriptTooManyRequestError,
    );
  });

  it('should throw YoutubeTranscriptNotAvailableError when transcript fetch returns non-OK non-429', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));
    nock('https://www.youtube.com')
      .get('/api/timedtext')
      .query({ lang: 'en', v: VIDEO_ID })
      .reply(500);

    const transcriptFetcher = new YoutubeTranscript();
    await expect(transcriptFetcher.fetchTranscript(VIDEO_ID)).rejects.toThrow(
      YoutubeTranscriptNotAvailableError,
    );
  });

  it('should throw YoutubeTranscriptNotAvailableError when transcript body has no matches', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));
    nock('https://www.youtube.com')
      .get('/api/timedtext')
      .query({ lang: 'en', v: VIDEO_ID })
      .reply(200, '<transcript></transcript>');

    const transcriptFetcher = new YoutubeTranscript();
    await expect(transcriptFetcher.fetchTranscript(VIDEO_ID)).rejects.toThrow(
      YoutubeTranscriptNotAvailableError,
    );
  });

  it('should include videoId on error instances', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-not-available.json'));

    const transcriptFetcher = new YoutubeTranscript();
    try {
      await transcriptFetcher.fetchTranscript(VIDEO_ID);
    } catch (error) {
      expect(error).toBeInstanceOf(YoutubeTranscriptNotAvailableError);
      expect((error as YoutubeTranscriptNotAvailableError).videoId).toBe(VIDEO_ID);
    }
  });

  it('should include lang and availableLangs on language error', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));

    const transcriptFetcher = new YoutubeTranscript({ lang: 'fr' });
    try {
      await transcriptFetcher.fetchTranscript(VIDEO_ID);
    } catch (error) {
      expect(error).toBeInstanceOf(YoutubeTranscriptNotAvailableLanguageError);
      const langError = error as YoutubeTranscriptNotAvailableLanguageError;
      expect(langError.lang).toBe('fr');
      expect(langError.availableLangs).toEqual(['en']);
      expect(langError.videoId).toBe(VIDEO_ID);
    }
  });
});

describe('YoutubeTranscript Caching', () => {
  it('should return cached result without making HTTP calls', async () => {
    const cachedData = JSON.stringify([
      { text: 'cached text', duration: 1.0, offset: 0, lang: 'en' },
    ]);

    const mockCache: CacheStrategy = {
      get: vi.fn().mockResolvedValue(cachedData),
      set: vi.fn().mockResolvedValue(undefined),
    };

    const transcriptFetcher = new YoutubeTranscript({ cache: mockCache });
    const result = await transcriptFetcher.fetchTranscript(VIDEO_ID);

    expect(result).toEqual([{ text: 'cached text', duration: 1.0, offset: 0, lang: 'en' }]);
    expect(mockCache.get).toHaveBeenCalledWith(`yt:transcript:${VIDEO_ID}:`);
    // No HTTP calls should be made
    expect(nock.pendingMocks()).toHaveLength(0);
  });

  it('should store result in cache after successful fetch', async () => {
    const mockCache: CacheStrategy = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue(undefined),
    };

    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));
    mockTranscript();

    const transcriptFetcher = new YoutubeTranscript({ cache: mockCache, cacheTTL: 5000 });
    await transcriptFetcher.fetchTranscript(VIDEO_ID);

    expect(mockCache.set).toHaveBeenCalledWith(
      `yt:transcript:${VIDEO_ID}:`,
      expect.any(String),
      5000,
    );

    const storedValue = JSON.parse(
      (mockCache.set as ReturnType<typeof vi.fn>).mock.calls[0][1] as string,
    );
    expect(storedValue).toEqual([
      { text: 'Hello world', duration: 1.5, offset: 0, lang: 'en' },
      { text: 'Second line', duration: 2.0, offset: 1.5, lang: 'en' },
    ]);
  });

  it('should continue fetching when cache returns invalid JSON', async () => {
    const mockCache: CacheStrategy = {
      get: vi.fn().mockResolvedValue('not valid json{{{'),
      set: vi.fn().mockResolvedValue(undefined),
    };

    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));
    mockTranscript();

    const transcriptFetcher = new YoutubeTranscript({ cache: mockCache });
    const result = await transcriptFetcher.fetchTranscript(VIDEO_ID);

    expect(result).toHaveLength(2);
    expect(result[0].text).toBe('Hello world');
  });

  it('should not throw when cache.set fails', async () => {
    const mockCache: CacheStrategy = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockRejectedValue(new Error('disk full')),
    };

    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));
    mockTranscript();

    const transcriptFetcher = new YoutubeTranscript({ cache: mockCache });
    const result = await transcriptFetcher.fetchTranscript(VIDEO_ID);

    expect(result).toHaveLength(2);
  });
});

describe('YoutubeTranscript.listLanguages', () => {
  it('should list available caption languages', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-multi-lang.json'));

    const yt = new YoutubeTranscript();
    const languages = await yt.listLanguages(VIDEO_ID);

    expect(languages).toEqual([
      { languageCode: 'en', languageName: 'English', isAutoGenerated: false },
      { languageCode: 'es', languageName: 'Spanish (auto-generated)', isAutoGenerated: true },
      { languageCode: 'fr', languageName: 'French', isAutoGenerated: false },
    ]);
  });

  it('should detect auto-generated captions via kind=asr', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-multi-lang.json'));

    const yt = new YoutubeTranscript();
    const languages = await yt.listLanguages(VIDEO_ID);

    const autoGenerated = languages.filter((l) => l.isAutoGenerated);
    expect(autoGenerated).toHaveLength(1);
    expect(autoGenerated[0].languageCode).toBe('es');
  });

  it('should use languageCode as fallback when name is missing', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));

    const yt = new YoutubeTranscript();
    const languages = await yt.listLanguages(VIDEO_ID);

    expect(languages).toEqual([{ languageCode: 'en', languageName: 'en', isAutoGenerated: false }]);
  });

  it('should not fetch transcript data', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-multi-lang.json'));
    // No transcript mock — if listLanguages tries to fetch it, nock will error

    const yt = new YoutubeTranscript();
    const languages = await yt.listLanguages(VIDEO_ID);

    expect(languages).toHaveLength(3);
  });

  it('should work via static method', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-multi-lang.json'));

    const languages = await YoutubeTranscript.listLanguages(VIDEO_ID);

    expect(languages).toHaveLength(3);
    expect(languages[0].languageCode).toBe('en');
  });

  it('should work via convenience export', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-multi-lang.json'));

    const languages = await listLanguages(VIDEO_ID);

    expect(languages).toHaveLength(3);
  });

  it('should respect disableHttps config', async () => {
    mockWatchPage('http');
    mockPlayer(loadJsonFixture('player-multi-lang.json'), 'http');

    const yt = new YoutubeTranscript({ disableHttps: true });
    const languages = await yt.listLanguages(VIDEO_ID);

    expect(languages).toHaveLength(3);
    expect(nock.isDone()).toBe(true);
  });

  it('should respect custom videoFetch and playerFetch', async () => {
    const mockVideoFetch = vi.fn().mockResolvedValue({
      ok: true,
      text: () => Promise.resolve('{"INNERTUBE_API_KEY":"test-key"}'),
    });

    const mockPlayerFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          captions: {
            playerCaptionsTracklistRenderer: {
              captionTracks: [{ languageCode: 'de', name: { simpleText: 'German' } }],
            },
          },
          playabilityStatus: { status: 'OK' },
        }),
    });

    const yt = new YoutubeTranscript({
      videoFetch: mockVideoFetch,
      playerFetch: mockPlayerFetch,
    });
    const languages = await yt.listLanguages('dQw4w9WgXcQ');

    expect(mockVideoFetch).toHaveBeenCalled();
    expect(mockPlayerFetch).toHaveBeenCalled();
    expect(languages).toEqual([
      { languageCode: 'de', languageName: 'German', isAutoGenerated: false },
    ]);
  });

  it('should throw YoutubeTranscriptDisabledError when captions are disabled', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-disabled.json'));

    const yt = new YoutubeTranscript();
    await expect(yt.listLanguages(VIDEO_ID)).rejects.toThrow(YoutubeTranscriptDisabledError);
  });

  it('should throw YoutubeTranscriptNotAvailableError when video has no captions', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-not-available.json'));

    const yt = new YoutubeTranscript();
    await expect(yt.listLanguages(VIDEO_ID)).rejects.toThrow(YoutubeTranscriptNotAvailableError);
  });

  it('should throw YoutubeTranscriptVideoUnavailableError when watch page returns non-OK', async () => {
    nock('https://www.youtube.com').get('/watch').query({ v: VIDEO_ID }).reply(404);

    const yt = new YoutubeTranscript();
    await expect(yt.listLanguages(VIDEO_ID)).rejects.toThrow(
      YoutubeTranscriptVideoUnavailableError,
    );
  });

  it('should throw YoutubeTranscriptTooManyRequestError when rate-limited', async () => {
    mockWatchPage('https', loadFixture('watch-recaptcha.html'));

    const yt = new YoutubeTranscript();
    await expect(yt.listLanguages(VIDEO_ID)).rejects.toThrow(YoutubeTranscriptTooManyRequestError);
  });
});

describe('Retry with exponential backoff', () => {
  it('should retry on 429 and succeed on next attempt', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));

    // First transcript request returns 429, second succeeds
    nock('https://www.youtube.com')
      .get('/api/timedtext')
      .query({ lang: 'en', v: VIDEO_ID })
      .reply(429);
    mockTranscript();

    const yt = new YoutubeTranscript({ retries: 1, retryDelay: 10 });
    const transcript = await yt.fetchTranscript(VIDEO_ID);

    expect(transcript).toHaveLength(2);
    expect(nock.isDone()).toBe(true);
  });

  it('should retry on 500 and succeed on next attempt', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));

    // First transcript request returns 500, second succeeds
    nock('https://www.youtube.com')
      .get('/api/timedtext')
      .query({ lang: 'en', v: VIDEO_ID })
      .reply(500);
    mockTranscript();

    const yt = new YoutubeTranscript({ retries: 1, retryDelay: 10 });
    const transcript = await yt.fetchTranscript(VIDEO_ID);

    expect(transcript).toHaveLength(2);
    expect(nock.isDone()).toBe(true);
  });

  it('should not retry on 400 (non-retryable client error)', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));

    nock('https://www.youtube.com')
      .get('/api/timedtext')
      .query({ lang: 'en', v: VIDEO_ID })
      .reply(400);

    const yt = new YoutubeTranscript({ retries: 2, retryDelay: 10 });
    await expect(yt.fetchTranscript(VIDEO_ID)).rejects.toThrow(YoutubeTranscriptNotAvailableError);
  });

  it('should exhaust retries and throw after max attempts', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));

    // All attempts return 429
    nock('https://www.youtube.com')
      .get('/api/timedtext')
      .query({ lang: 'en', v: VIDEO_ID })
      .times(3)
      .reply(429);

    const yt = new YoutubeTranscript({ retries: 2, retryDelay: 10 });
    await expect(yt.fetchTranscript(VIDEO_ID)).rejects.toThrow(
      YoutubeTranscriptTooManyRequestError,
    );
    expect(nock.isDone()).toBe(true);
  });

  it('should retry watch page fetch on 5xx', async () => {
    // First watch page returns 500, second succeeds
    nock('https://www.youtube.com').get('/watch').query({ v: VIDEO_ID }).reply(500);
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));
    mockTranscript();

    const yt = new YoutubeTranscript({ retries: 1, retryDelay: 10 });
    const transcript = await yt.fetchTranscript(VIDEO_ID);

    expect(transcript).toHaveLength(2);
    expect(nock.isDone()).toBe(true);
  });

  it('should retry player fetch on 5xx', async () => {
    mockWatchPage();

    // First player request returns 503, second succeeds
    nock('https://www.youtube.com').post('/youtubei/v1/player').query({ key: API_KEY }).reply(503);
    mockPlayer(loadJsonFixture('player-success.json'));
    mockTranscript();

    const yt = new YoutubeTranscript({ retries: 1, retryDelay: 10 });
    const transcript = await yt.fetchTranscript(VIDEO_ID);

    expect(transcript).toHaveLength(2);
    expect(nock.isDone()).toBe(true);
  });

  it('should default to 0 retries (no retry behavior)', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));

    nock('https://www.youtube.com')
      .get('/api/timedtext')
      .query({ lang: 'en', v: VIDEO_ID })
      .reply(429);

    const yt = new YoutubeTranscript();
    await expect(yt.fetchTranscript(VIDEO_ID)).rejects.toThrow(
      YoutubeTranscriptTooManyRequestError,
    );
  });
});

describe('AbortController support', () => {
  it('should abort fetch when signal is aborted before call', async () => {
    const controller = new AbortController();
    controller.abort();

    const yt = new YoutubeTranscript({ signal: controller.signal });
    await expect(yt.fetchTranscript(VIDEO_ID)).rejects.toThrow();
  });

  it('should abort listLanguages when signal is aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    const yt = new YoutubeTranscript({ signal: controller.signal });
    await expect(yt.listLanguages(VIDEO_ID)).rejects.toThrow();
  });

  it('should pass signal to custom fetch functions', async () => {
    const controller = new AbortController();

    const mockVideoFetch = vi.fn().mockResolvedValue({
      ok: true,
      text: () => Promise.resolve('{"INNERTUBE_API_KEY":"test-key"}'),
    });

    const mockPlayerFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          captions: {
            playerCaptionsTracklistRenderer: {
              captionTracks: [{ baseUrl: 'https://example.com/transcript', languageCode: 'en' }],
            },
          },
          playabilityStatus: { status: 'OK' },
        }),
    });

    const mockTranscriptFetch = vi.fn().mockResolvedValue({
      ok: true,
      text: () => Promise.resolve('<text start="0" dur="1.5">Hello</text>'),
    });

    const yt = new YoutubeTranscript({
      signal: controller.signal,
      videoFetch: mockVideoFetch,
      playerFetch: mockPlayerFetch,
      transcriptFetch: mockTranscriptFetch,
    });

    await yt.fetchTranscript('dQw4w9WgXcQ');

    // Verify signal was passed through to all custom fetch functions
    expect(mockVideoFetch).toHaveBeenCalledWith(
      expect.objectContaining({ signal: controller.signal }),
    );
    expect(mockPlayerFetch).toHaveBeenCalledWith(
      expect.objectContaining({ signal: controller.signal }),
    );
    expect(mockTranscriptFetch).toHaveBeenCalledWith(
      expect.objectContaining({ signal: controller.signal }),
    );
  });

  it('should abort during retry delay', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));

    nock('https://www.youtube.com')
      .get('/api/timedtext')
      .query({ lang: 'en', v: VIDEO_ID })
      .reply(429);

    const controller = new AbortController();

    const yt = new YoutubeTranscript({
      retries: 3,
      retryDelay: 60000, // Long delay — abort should fire first
      signal: controller.signal,
    });

    const promise = yt.fetchTranscript(VIDEO_ID);

    // Abort after a brief tick to let the first attempt + retry delay start
    setTimeout(() => controller.abort(), 50);

    await expect(promise).rejects.toThrow();
  });
});

describe('Video details (videoDetails: true)', () => {
  it('should return TranscriptResult with videoDetails when configured', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));
    mockTranscript();

    const yt = new YoutubeTranscript({ videoDetails: true });
    const result = (await yt.fetchTranscript(VIDEO_ID)) as TranscriptResult;

    expect(result.videoDetails).toBeDefined();
    expect(result.segments).toBeDefined();
    expect(result.videoDetails.videoId).toBe(VIDEO_ID);
    expect(result.videoDetails.title).toBe('Test Video Title');
    expect(result.videoDetails.author).toBe('Test Author');
    expect(result.videoDetails.channelId).toBe('UCtest1234567890');
    expect(result.videoDetails.lengthSeconds).toBe(120);
    expect(result.videoDetails.viewCount).toBe(1000000);
    expect(result.videoDetails.description).toBe('This is a test video description');
    expect(result.videoDetails.keywords).toEqual(['test', 'video']);
    expect(result.videoDetails.thumbnails).toHaveLength(2);
    expect(result.videoDetails.isLiveContent).toBe(false);
    expect(result.segments).toEqual([
      { text: 'Hello world', duration: 1.5, offset: 0, lang: 'en' },
      { text: 'Second line', duration: 2.0, offset: 1.5, lang: 'en' },
    ]);
  });

  it('should return TranscriptSegment[] without videoDetails by default', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));
    mockTranscript();

    const yt = new YoutubeTranscript();
    const result = await yt.fetchTranscript(VIDEO_ID);

    expect(Array.isArray(result)).toBe(true);
    expect(result).toHaveLength(2);
    expect((result as TranscriptResult).videoDetails).toBeUndefined();
  });

  it('should work via static method with videoDetails', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));
    mockTranscript();

    const result = await YoutubeTranscript.fetchTranscript(VIDEO_ID, { videoDetails: true });

    expect(result.videoDetails).toBeDefined();
    expect(result.segments).toBeDefined();
    expect(result.videoDetails.title).toBe('Test Video Title');
  });

  it('should work via convenience export with videoDetails', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));
    mockTranscript();

    const result = await fetchTranscript(VIDEO_ID, { videoDetails: true });

    expect(result.videoDetails).toBeDefined();
    expect(result.segments).toBeDefined();
  });

  it('should use separate cache key when videoDetails is requested', async () => {
    const mockCache: CacheStrategy = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue(undefined),
    };

    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));
    mockTranscript();

    const yt = new YoutubeTranscript({ cache: mockCache, videoDetails: true });
    await yt.fetchTranscript(VIDEO_ID);

    // Should use the +details cache key
    expect(mockCache.get).toHaveBeenCalledWith(`yt:transcript+details:${VIDEO_ID}:`);
    expect(mockCache.set).toHaveBeenCalledWith(
      `yt:transcript+details:${VIDEO_ID}:`,
      expect.any(String),
      undefined,
    );

    // Verify the cached value includes videoDetails
    const storedValue = JSON.parse(
      (mockCache.set as ReturnType<typeof vi.fn>).mock.calls[0][1] as string,
    );
    expect(storedValue.videoDetails).toBeDefined();
    expect(storedValue.segments).toBeDefined();
  });

  it('should return cached TranscriptResult when videoDetails cache hit', async () => {
    const cachedResult: TranscriptResult = {
      videoDetails: {
        videoId: VIDEO_ID,
        title: 'Cached Title',
        author: 'Cached Author',
        channelId: 'UCcached',
        lengthSeconds: 60,
        viewCount: 500,
        description: 'cached',
        keywords: [],
        thumbnails: [],
        isLiveContent: false,
      },
      segments: [{ text: 'cached text', duration: 1.0, offset: 0, lang: 'en' }],
    };

    const mockCache: CacheStrategy = {
      get: vi.fn().mockResolvedValue(JSON.stringify(cachedResult)),
      set: vi.fn().mockResolvedValue(undefined),
    };

    const yt = new YoutubeTranscript({ cache: mockCache, videoDetails: true });
    const result = (await yt.fetchTranscript(VIDEO_ID)) as TranscriptResult;

    expect(result.videoDetails.title).toBe('Cached Title');
    expect(result.segments[0].text).toBe('cached text');
  });

  it('should handle missing videoDetails in player response gracefully', async () => {
    mockWatchPage();
    // Use a player response without videoDetails
    mockPlayer({
      playabilityStatus: { status: 'OK' },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            {
              baseUrl: `https://www.youtube.com/api/timedtext?lang=en&v=${VIDEO_ID}`,
              languageCode: 'en',
            },
          ],
        },
      },
    });
    mockTranscript();

    const yt = new YoutubeTranscript({ videoDetails: true });
    const result = (await yt.fetchTranscript(VIDEO_ID)) as TranscriptResult;

    // Should fallback to defaults
    expect(result.videoDetails.videoId).toBe(VIDEO_ID);
    expect(result.videoDetails.title).toBe('');
    expect(result.videoDetails.author).toBe('');
    expect(result.videoDetails.lengthSeconds).toBe(0);
    expect(result.videoDetails.viewCount).toBe(0);
    expect(result.videoDetails.keywords).toEqual([]);
    expect(result.videoDetails.thumbnails).toEqual([]);
  });

  it('should parse lengthSeconds and viewCount as numbers', async () => {
    mockWatchPage();
    mockPlayer(loadJsonFixture('player-success.json'));
    mockTranscript();

    const yt = new YoutubeTranscript({ videoDetails: true });
    const result = (await yt.fetchTranscript(VIDEO_ID)) as TranscriptResult;

    expect(typeof result.videoDetails.lengthSeconds).toBe('number');
    expect(typeof result.videoDetails.viewCount).toBe('number');
  });
});
