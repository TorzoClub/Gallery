import { describe, expect, it } from 'vitest'
import {
  DEFAULT_INSTANCE_CONFIG,
  InstanceConfigUpdateSchema,
  assertInstanceConfigWithinHardLimit,
  loadEnvConfig,
  mergeInstanceConfig,
  parseInstanceConfig,
} from '../../src/server/config'

const base_env = {
  APP_ENV: 'test',
  HTTP_PORT: '7011',
  HTTP_HOST: '127.0.0.1',
  STORAGE_PATH: './tmp-test-storage',
  LOG_LEVEL: 'info',
  ADMIN_PASSWORD: 'pass',
  JWT_SECRET: '01234567890123456789012345678901',
  CORS_ORIGINS: 'http://localhost:3000,http://localhost:3001',
  API_BASE_PATH: '/torzo-gallery-server/',
  PUBLIC_BASE_URL: 'http://example.test/',
  HTTP_BODY_HARD_LIMIT_BYTES: String(32 * 1024 * 1024),
}

describe('env config', () => {
  it('disables submission delays by default and validates timer values', () => {
    expect(loadEnvConfig(base_env).submission_stage_delay_ms).toBe(0)
    const parse = (value: string) => loadEnvConfig({ ...base_env, SUBMISSION_STAGE_DELAY_MS: value })
    expect(parse('30000').submission_stage_delay_ms).toBe(30_000)
    for (const invalid of ['-1', '0.5', '30s', '2147483648']) {
      expect(() => parse(invalid)).toThrow(/SUBMISSION_STAGE_DELAY_MS/)
    }
  })

  it('defaults image processing timeout to 1800 seconds and validates it', () => {
    expect(loadEnvConfig(base_env).image_processing_timeout_ms).toBe(1_800_000)
    const parse = (value: string) => loadEnvConfig({
      ...base_env,
      IMAGE_PROCESSING_TIMEOUT_SECONDS: value,
    })
    expect(parse('3600').image_processing_timeout_ms).toBe(3_600_000)
    expect(parse('2147483').image_processing_timeout_ms).toBe(2_147_483_000)
    for (const invalid of ['0', '-1', '0.5', '30s', '2147484']) {
      expect(() => parse(invalid)).toThrow(/IMAGE_PROCESSING_TIMEOUT_SECONDS/)
    }
  })

  it('normalizes paths and CORS', () => {
    const config = loadEnvConfig(base_env)
    expect(config.api_base_path).toBe('/torzo-gallery-server')
    expect(config.public_base_url).toBe('http://example.test')
    expect(config.cors_origins).toEqual([
      'http://localhost:3000',
      'http://localhost:3001',
    ])
    expect(config.app_env).toBe('test')
    expect(config.http_port).toBe(7011)
    expect(config.hostname).toBe('127.0.0.1')
  })

  it('prefers HTTP_HOSTNAME over the legacy HTTP_HOST alias', () => {
    const config = loadEnvConfig({
      ...base_env,
      HTTP_HOSTNAME: '0.0.0.0',
      HTTP_HOST: '127.0.0.1',
    })
    expect(config.hostname).toBe('0.0.0.0')
  })

  it('defaults to wildcard CORS in non-production and empty in production', () => {
    const dev = loadEnvConfig({ ...base_env, CORS_ORIGINS: undefined })
    expect(dev.cors_origins).toEqual(['*'])

    const prod = loadEnvConfig({
      ...base_env,
      APP_ENV: 'production',
      CORS_ORIGINS: undefined,
    })
    expect(prod.cors_origins).toEqual([])
  })

  it('requires production secrets and public base url', () => {
    expect(() => loadEnvConfig({
      ...base_env,
      APP_ENV: 'production',
      JWT_SECRET: 'short',
    })).toThrowError(/JWT_SECRET/)

    expect(() => loadEnvConfig({
      ...base_env,
      APP_ENV: 'production',
      PUBLIC_BASE_URL: undefined,
    })).toThrowError(/PUBLIC_BASE_URL/)
  })
})

describe('instance config', () => {
  it('fills defaults and validates ranges', () => {
    const config = parseInstanceConfig({})
    expect(config).toEqual(DEFAULT_INSTANCE_CONFIG)
    expect(config.avif_source_quality).toBe(75)
    expect(config.image_processing_effort).toBe(8)

    expect(() => parseInstanceConfig({
      ...DEFAULT_INSTANCE_CONFIG,
      image_thumb_size: 1,
    })).toThrowError()
  })

  it('merges partial updates and enforces the hard upload limit', () => {
    const next = mergeInstanceConfig(DEFAULT_INSTANCE_CONFIG, {
      image_thumb_size: 800,
      max_upload_bytes: 1024 * 1024,
    })
    expect(next.image_thumb_size).toBe(800)
    expect(next.max_upload_bytes).toBe(1024 * 1024)
    expect(next.image_thumb_quality).toBe(DEFAULT_INSTANCE_CONFIG.image_thumb_quality)

    expect(() => InstanceConfigUpdateSchema.parse({
      image_thumb_size: 800,
      APP_ENV: 'production',
    })).toThrowError()

    expect(() => assertInstanceConfigWithinHardLimit(next, 512 * 1024))
      .toThrowError(/HTTP_BODY_HARD_LIMIT_BYTES/)
  })
})
