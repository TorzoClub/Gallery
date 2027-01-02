import { createHash } from 'node:crypto'
import * as z from 'zod'
import { previewSchema } from './photo-preview'
import {
  asGalleryID,
  asMemberID,
  asPhotoID,
  type GalleryID,
  type PhotoID,
} from '../common/ID'
import {
  badRequest,
  conflict,
  forbidden,
  notFound,
} from '../common/error'
import {
  avatarThumbFilename,
  isSafeFilename,
  photoThumbFilename,
} from '../common/image-name'
import {
  InstanceConfigUpdateSchema,
  assertInstanceConfigWithinHardLimit,
  mergeInstanceConfig,
  type InstanceConfig,
} from '../config/instance'
import { type EnvConfig } from '../config'
import {
  galleryCanSubmission,
  galleryInEvent,
  galleryPhotoByMember,
  galleryVotesForMember,
  memberHasSubmitted,
  type Gallery,
} from '../core/Gallery'
import { asQQNumber } from '../core/Member'
import {
  findGallery,
  findMemberById,
  findMemberByQQ,
  findPhoto,
  allocateId,
  poolAddPhotoReserved,
  poolClearMemberGalleryVotes,
  poolCreateGallery,
  poolCreateMember,
  poolCreateMemberReserved,
  poolCreateEmpty,
  poolDeleteMember,
  poolGalleriesSorted,
  poolRemoveGallery,
  poolRemovePhoto,
  poolSubmitPhotoReserved,
  poolSubmitVotes,
  poolUpdateGallery,
  poolUpdateMember,
  poolUpdatePhoto,
  poolSortPhotos,
  poolRemoveSubmission,
  type Pool,
} from '../core/Pool'
import { type Photo } from '../core/Photo'
import type { ImagePipeline } from './prepare-photo'
import { toClientPhoto, toClientPool } from './to-client-pool'
import type { ClientMemberView, ClientPool } from '../../shared/client-pool'
import { BUILD_DATE, GIT_HASH } from '../../shared/build-info'
import { PHOTO_PROCESSING_FAILURE_LIMIT } from '../../shared/photo-processing'

import {
  adminPoolDto,
  galleryDto,
  memberDto,
  memberHomeDto,
  photoDto,
  publicGalleryDto,
  publicHomeDto,
  publicPhotoDto,
  voteDto,
  type AdminPoolDTO,
  type GalleryDTO,
  type MemberDTO,
  type PhotoDTO,
  type PublicGalleryDTO,
  type PublicHomeDTO,
  type PublicPhotoDTO,
  type VoteDTO,
} from './serializers'

export type QueryContext = {
  pool: Pool
  env: EnvConfig
  config: InstanceConfig
  instance_hash: string
  app_startup_time: number
  now: Date
}

export type PreparationContext = QueryContext & {
  receivePhoto: ImagePipeline['receivePhoto']
  receiveReplacement: ImagePipeline['receiveReplacement']
  submissionIntent(key: string, token: string, release: boolean): void
  preparePhoto: ImagePipeline['preparePhoto']
  prepareAvatar: ImagePipeline['prepareAvatar']
  refreshThumb: ImagePipeline['refreshThumb']
  preview: ImagePipeline['preview']
  refreshAvatar: ImagePipeline['refreshAvatar']
  innerMutate: (name: string, payload: unknown) => Promise<unknown>
}

export type MutationContext = QueryContext

export type QueryDef<I, O> = {
  schema: z.ZodType<I>
  admin: boolean
  run: (ctx: QueryContext, payload: I) => O
}

export type MutationOutcome<O> = {
  pool: Pool
  result: O
  instance_config?: InstanceConfig
}

export type MutationDef<I, O, P = undefined> = {
  schema: z.ZodType<I>
  admin: boolean
  prepare?: (ctx: PreparationContext, payload: I) => Promise<P>
  commit: (ctx: MutationContext, payload: I, prepared: P) => MutationOutcome<O>
}

function defineQuery<I, O>(definition: QueryDef<I, O>): QueryDef<I, O> {
  return definition
}

function defineMutation<I, O, P = undefined>(
  definition: MutationDef<I, O, P>,
): MutationDef<I, O, P> {
  return definition
}

const idSchema = z.number().int().positive()
const qqSchema = z.number().int().positive()
const tempIdSchema = z.string().min(1).refine(isSafeFilename, '非法的 temp_id')
const dateSchema = z.iso.datetime()
const photoIdsSchema = z.array(idSchema).min(1)

const GalleryCreateSchema = z.object({
  name: z.string().min(1).max(256),
  index: z.number().int().nonnegative(),
  vote_limit: z.number().int().nonnegative(),
  event_start: dateSchema,
  submission_expire: dateSchema,
  event_end: dateSchema,
})

const GalleryUpdateSchema = GalleryCreateSchema.partial().strict()

const MemberCreateSchema = z.object({
  qq_num: qqSchema,
  name: z.string().min(1),
  avatar_temp_id: tempIdSchema,
})

const MemberUpdateSchema = z.object({
  name: z.string().min(1).optional(),
  avatar_temp_id: tempIdSchema.optional(),
}).strict()

const PhotoCreateSchema = z.object({
  gallery_id: idSchema,
  member_id: idSchema,
  desc: z.string(),
  index: z.number().int().nonnegative().default(0),
  temp_id: tempIdSchema,
})

const PhotoUpdateSchema = z.object({
  gallery_id: idSchema.optional(),
  member_id: idSchema.optional(),
  desc: z.string().optional(),
  index: z.number().int().nonnegative().optional(),
  temp_id: tempIdSchema.optional(),
}).strict()

const SubmissionCreateSchema = z.object({
  gallery_id: idSchema,
  qq_num: qqSchema,
  desc: z.string(),
  temp_id: tempIdSchema,
})

const AcceptSubmissionSchema = SubmissionCreateSchema.extend({
  request_id: z.uuidv4(),
  preview: previewSchema.optional(),
})

const EditSubmissionSchema = z.object({
  photo_id: idSchema,
  qq_num: qqSchema,
  desc: z.string().optional(),
  temp_id: tempIdSchema,
  request_id: z.uuidv4(),
  preview: previewSchema.optional(),
}).strict()

function submissionTarget(ctx: QueryContext, payload: z.infer<typeof AcceptSubmissionSchema>) {
  const member = findMemberByQQ(ctx.pool, asQQNumber(payload.qq_num))
  const gallery = findGallery(ctx.pool, toGalleryID(payload.gallery_id))
  const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
  const existing = galleryPhotoByMember(gallery, member.id)
  if (existing?.submission_key === payload.request_id && existing.submission_fingerprint === fingerprint) {
    return { member, gallery, fingerprint, existing }
  }
  if (existing || ctx.pool.galleries.some(item => item.photos.some(photo =>
    photo.submission_key === payload.request_id || photo.edit_key === payload.request_id,
  ))) {
    throw conflict('请勿重复投稿或更改已受理的请求')
  }
  assertCanSubmit(gallery, ctx.now)
  return { member, gallery, fingerprint, existing: undefined }
}

function submissionEditTarget(ctx: QueryContext, payload: z.infer<typeof EditSubmissionSchema>) {
  const member = findMemberByQQ(ctx.pool, asQQNumber(payload.qq_num))
  const found = findPhoto(ctx.pool, toPhotoID(payload.photo_id))
  ensurePhotoAuthor(found.photo, Number(member.id))
  const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
  if (found.photo.edit_key === payload.request_id && found.photo.edit_fingerprint === fingerprint) {
    return { member, found, fingerprint, existing: found.photo }
  }
  const key_used = ctx.pool.galleries.some(item => item.photos.some(photo =>
    photo.submission_key === payload.request_id || photo.edit_key === payload.request_id,
  ))
  if (key_used) {
    throw conflict('请勿重复使用或更改已受理的请求')
  }
  if (!galleryCanSubmission(ctx.now, found.gallery)) {
    throw forbidden('当前不在投稿期间，不能编辑投稿')
  }
  return { member, found, fingerprint, existing: undefined }
}

const SubmissionUpdateSchema = z.object({
  photo_id: idSchema,
  qq_num: qqSchema,
  desc: z.string().optional(),
  temp_id: tempIdSchema.optional(),
})

const SubmissionCancelSchema = z.object({
  photo_id: idSchema,
  qq_num: qqSchema,
})

const VoteSchema = z.object({
  gallery_id: idSchema,
  qq_num: qqSchema,
  photo_ids: photoIdsSchema,
})

const GalleryIDPayloadSchema = z.object({ gallery_id: idSchema })
const PhotoSortSchema = z.object({
  gallery_id: idSchema,
  photo_ids: z.array(idSchema),
}).strict()
const PhotoIDPayloadSchema = z.object({ photo_id: idSchema })
const MemberIDPayloadSchema = z.object({ member_id: idSchema })
const SubmissionLookupSchema = z.object({
  gallery_id: idSchema,
  qq_num: qqSchema,
})
const MemberLookupSchema = z.object({ qq_num: qqSchema })
const EmptySchema = z.object({})

export const inner_mutations = {
  allocateId: defineMutation<Record<string, never>, number>({
    schema: EmptySchema,
    admin: false,
    commit: (ctx) => {
      const allocated = allocateId(ctx.pool)
      return {
        pool: allocated.pool,
        result: allocated.id,
      }
    },
  }),
}

const MemberGalleryPayloadSchema = z.object({
  member_id: idSchema,
  gallery_id: idSchema,
})

const InstanceConfigUpdatePayloadSchema = InstanceConfigUpdateSchema

function toDate(value: string): Date {
  return new Date(value)
}

function toGalleryID(value: number): GalleryID {
  return asGalleryID(value)
}

function toPhotoID(value: number): PhotoID {
  return asPhotoID(value)
}

function findSubmissionPhoto(gallery: Gallery, member_id: number) {
  return gallery.photos.find((photo) => Number(photo.member_id) === member_id)
}

function ensurePhotoAuthor(photo: Photo, member_id: number): void {
  if (Number(photo.member_id) !== member_id) {
    throw forbidden('不能操作其他成员的投稿')
  }
}

export const queries = {
  listGalleries: defineQuery({
    schema: EmptySchema,
    admin: false,
    run: (ctx): PublicHomeDTO => publicHomeDto({
      pool: ctx.pool,
      env: ctx.env, instance_hash: ctx.instance_hash,
      now: ctx.now,
    }),
  }),

  getGallery: defineQuery({
    schema: GalleryIDPayloadSchema,
    admin: false,
    run: (ctx, payload): PublicGalleryDTO => {
      const gallery = findGallery(ctx.pool, toGalleryID(payload.gallery_id))
      return publicGalleryDto({
        pool: ctx.pool,
        gallery,
        env: ctx.env, instance_hash: ctx.instance_hash,
        now: ctx.now,
        hide_member: galleryInEvent(ctx.now, gallery),
      })
    },
  }),

  getPhoto: defineQuery({
    schema: PhotoIDPayloadSchema,
    admin: false,
    run: (ctx, payload): PublicPhotoDTO => {
      const found = findPhoto(ctx.pool, toPhotoID(payload.photo_id))
      return publicPhotoDto({
        pool: ctx.pool,
        gallery: found.gallery,
        photo: found.photo,
        env: ctx.env, instance_hash: ctx.instance_hash,
        hide_member: galleryInEvent(ctx.now, found.gallery),
      })
    },
  }),

  getSubmission: defineQuery({
    schema: SubmissionLookupSchema,
    admin: false,
    run: (ctx, payload): PublicPhotoDTO | null => {
      const member = findMemberByQQ(ctx.pool, asQQNumber(payload.qq_num))
      const gallery = findGallery(ctx.pool, toGalleryID(payload.gallery_id))
      const photo = findSubmissionPhoto(gallery, Number(member.id))
      return photo === undefined
        ? null
        : publicPhotoDto({ pool: ctx.pool, gallery, photo, env: ctx.env, instance_hash: ctx.instance_hash })
    },
  }),

  confirmMember: defineQuery({
    schema: MemberLookupSchema,
    admin: false,
    run: (ctx, payload): { value: boolean } => {
      const member = ctx.pool.members.get(asQQNumber(payload.qq_num))
      return { value: member !== undefined }
    },
  }),

  getMemberPhotos: defineQuery({
    schema: MemberLookupSchema,
    admin: false,
    run: (ctx, payload): PublicHomeDTO => {
      const member = findMemberByQQ(ctx.pool, asQQNumber(payload.qq_num))
      return memberHomeDto({
        pool: ctx.pool,
        env: ctx.env, instance_hash: ctx.instance_hash,
        now: ctx.now,
        member,
      })
    },
  }),

  fetchClientPool: defineQuery({
    schema: EmptySchema,
    admin: false,
    run: (ctx): ClientPool => toClientPool(ctx.pool, ctx.now, {
      instance_hash: ctx.instance_hash,
      app_startup_time: ctx.app_startup_time,
      version_time: Date.now(),
      build_date: BUILD_DATE,
      git_hash: GIT_HASH,
    }),
  }),

  fetchMemberView: defineQuery({
    schema: MemberLookupSchema,
    admin: false,
    run: (ctx, payload): ClientMemberView => {
      const member = findMemberByQQ(ctx.pool, asQQNumber(payload.qq_num))
      const active_gallery = poolGalleriesSorted(ctx.pool)
        .find(gallery => galleryInEvent(ctx.now, gallery))
      if (active_gallery === undefined) {
        return {
          member_id: Number(member.id),
          active_gallery_id: null,
          vote_submitted: false,
          voted_photo_ids: [],
          submitted_photo: null,
        }
      }

      const submitted = galleryPhotoByMember(active_gallery, member.id)
      const votes = galleryVotesForMember(active_gallery, member.id)
      return {
        member_id: Number(member.id),
        active_gallery_id: Number(active_gallery.id),
        vote_submitted: votes.length > 0,
        voted_photo_ids: votes.map(vote => Number(vote.photo_id)),
        submitted_photo: submitted === undefined ? null : toClientPhoto(submitted),
      }
    },
  }),

  adminFetchPool: defineQuery({
    schema: EmptySchema,
    admin: true,
    run: (ctx): AdminPoolDTO => adminPoolDto({
      pool: ctx.pool,
      env: ctx.env,
      instance_hash: ctx.instance_hash,
      app_startup_time: ctx.app_startup_time,
      version_time: Date.now(),
      build_date: BUILD_DATE,
      git_hash: GIT_HASH,
      now: ctx.now,
      instance_config: ctx.config,
    }),
  }),
}


export const mutations = {
  submissionIntent: defineMutation({
    schema: SubmissionLookupSchema.extend({
      intent_id: z.uuidv4(),
      release: z.boolean(),
      photo_id: idSchema.optional(),
    }),
    admin: false,
    prepare: async (ctx, payload) => {
      const member = findMemberByQQ(ctx.pool, asQQNumber(payload.qq_num))
      const gallery = findGallery(ctx.pool, toGalleryID(payload.gallery_id))
      if (!payload.release) {
        if (payload.photo_id !== undefined) {
          const photo = findPhoto(ctx.pool, toPhotoID(payload.photo_id))
          ensurePhotoAuthor(photo.photo, Number(member.id))
          if (photo.gallery.id !== gallery.id) {
            throw badRequest('相片不属于该相册')
          }
          if (!galleryCanSubmission(ctx.now, gallery)) {
            throw forbidden('当前不在投稿期间，不能编辑投稿')
          }
        } else {
          assertCanSubmit(gallery, ctx.now)
          if (memberHasSubmitted(gallery, member.id)) {
            throw conflict('该成员已有投稿')
          }
        }
      }
      ctx.submissionIntent(`${gallery.id}:${member.id}`, payload.intent_id, payload.release)
    },
    commit: ctx => ({ pool: ctx.pool, result: { ok: true } }),
  }),

  acceptSubmission: defineMutation({
    schema: AcceptSubmissionSchema,
    admin: false,
    prepare: async (ctx, payload) => {
      const { member, gallery, existing } = submissionTarget(ctx, payload)
      if (existing) {
        return undefined
      }
      const id = await ctx.innerMutate('allocateId', {})
      if (typeof id !== 'number') {
        throw new Error('allocateId 返回了非法 ID')
      }
      return ctx.receivePhoto({
        gallery_id: gallery.id, member_id: member.id, photo_id: toPhotoID(id),
        temp_id: payload.temp_id, desc: payload.desc, preview: payload.preview,
      })
    },
    commit: (ctx, payload, prepared) => {
      const { member, gallery, existing, fingerprint } = submissionTarget(ctx, payload)
      if (!prepared && !existing) {
        throw conflict('原投稿已撤回')
      }
      const next = existing
        ? { pool: ctx.pool, gallery, photo: existing }
        : poolSubmitPhotoReserved(ctx.pool, ctx.now, gallery.id, member.id, {
            ...prepared!, submission_key: payload.request_id, submission_fingerprint: fingerprint,
          })
      return {
        pool: next.pool,
        result: publicPhotoDto({ ...next, env: ctx.env, instance_hash: ctx.instance_hash, hide_member: true }),
      }
    },
  }),

  acceptSubmissionEdit: defineMutation({
    schema: EditSubmissionSchema,
    admin: false,
    prepare: async (ctx, payload) => {
      const target = submissionEditTarget(ctx, payload)
      if (target.existing) {
        return undefined
      }
      const { photo, gallery } = target.found
      return ctx.receiveReplacement({
        gallery_id: gallery.id,
        photo_id: photo.id,
        temp_id: payload.temp_id,
        desc: payload.desc ?? photo.desc,
        index: photo.index,
        member_id: photo.member_id,
        old_src: photo.src,
        old_preview_url: photo.preview_url ?? null,
        preview: payload.preview,
      })
    },
    commit: (ctx, payload, prepared) => {
      const target = submissionEditTarget(ctx, payload)
      const { photo, gallery } = target.found
      if (target.existing) {
        return {
          pool: ctx.pool,
          result: publicPhotoDto({
            pool: ctx.pool, gallery, photo: target.existing,
            env: ctx.env, instance_hash: ctx.instance_hash,
          }),
        }
      }
      if (!prepared) {
        throw conflict('原投稿已撤回')
      }
      if (photo.src !== prepared.old_src) {
        throw conflict('相片已更换')
      }
      const next = poolUpdatePhoto(ctx.pool, ctx.now, gallery.id, photo.id, prepared.same_content
        ? {
            ...(payload.desc === undefined ? {} : { desc: payload.desc }),
            edit_key: payload.request_id,
            edit_fingerprint: target.fingerprint,
          }
        : {
            ...(payload.desc === undefined ? {} : { desc: payload.desc }),
            src: prepared.draft.src,
            width: prepared.draft.width,
            height: prepared.draft.height,
            average_color: prepared.draft.average_color ?? null,
            preview_url: prepared.draft.preview_url ?? null,
            has_hdr_optimized: false,
            processing_status: 'RECEIVED',
            processing_failures: 0,
            edit_key: payload.request_id,
            edit_fingerprint: target.fingerprint,
          })
      return {
        pool: next.pool,
        result: publicPhotoDto({
          pool: next.pool, gallery: next.gallery, photo: next.photo,
          env: ctx.env, instance_hash: ctx.instance_hash,
        }),
      }
    },
  }),

  submitPhoto: defineMutation({
    schema: SubmissionCreateSchema,
    admin: false,
    prepare: async (ctx, payload) => {
      const member = findMemberByQQ(ctx.pool, asQQNumber(payload.qq_num))
      const gallery = findGallery(ctx.pool, toGalleryID(payload.gallery_id))

      if (!galleryCanSubmission(ctx.now, gallery)) {
        throw forbidden('当前不在投稿期间，不能投稿')
      }
      if (memberHasSubmitted(gallery, member.id)) {
        throw conflict('该成员已经在这个相册投过稿了')
      }

      const allocated = await ctx.innerMutate('allocateId', {})
      if (typeof allocated !== 'number') {
        throw new Error('allocateId 返回了非法 ID')
      } else {
        return ctx.preparePhoto({
          photo_id: toPhotoID(allocated),
          temp_id: payload.temp_id,
          desc: payload.desc,
          index: 0,
          member_id: member.id,
          gallery_id: gallery.id,
        })
      }
    },
    commit: (ctx, payload, prepared) => {
      const member = findMemberByQQ(ctx.pool, asQQNumber(payload.qq_num))
      const gallery = findGallery(ctx.pool, toGalleryID(payload.gallery_id))

      if (!galleryCanSubmission(ctx.now, gallery)) {
        throw forbidden('当前不在投稿期间，不能投稿')
      }
      if (memberHasSubmitted(gallery, member.id)) {
        throw conflict('该成员已经在这个相册投过稿了')
      }

      const next = poolSubmitPhotoReserved(
        ctx.pool,
        ctx.now,
        gallery.id,
        member.id,
        prepared,
      )
      return {
        pool: next.pool,
        result: publicPhotoDto({
          pool: next.pool,
          gallery: next.gallery,
          photo: next.photo,
          env: ctx.env, instance_hash: ctx.instance_hash,
        }),
      }
    },
  }),

  updateSubmission: defineMutation({
    schema: SubmissionUpdateSchema,
    admin: false,
    prepare: async (ctx, payload) => {
      if (payload.temp_id === undefined) {
        return undefined
      }

      const member = findMemberByQQ(ctx.pool, asQQNumber(payload.qq_num))
      const found = findPhoto(ctx.pool, toPhotoID(payload.photo_id))
      ensurePhotoAuthor(found.photo, Number(member.id))
      if (!galleryCanSubmission(ctx.now, found.gallery)) {
        throw forbidden('当前不在投稿期间，不能编辑投稿')
      }

      return ctx.preparePhoto({
        photo_id: found.photo.id,
        temp_id: payload.temp_id,
        desc: payload.desc ?? found.photo.desc,
        index: found.photo.index,
        member_id: found.photo.member_id,
        gallery_id: found.gallery.id,
      })
    },
    commit: (ctx, payload, prepared) => {
      const member = findMemberByQQ(ctx.pool, asQQNumber(payload.qq_num))
      const found = findPhoto(ctx.pool, toPhotoID(payload.photo_id))
      ensurePhotoAuthor(found.photo, Number(member.id))
      if (!galleryCanSubmission(ctx.now, found.gallery)) {
        throw forbidden('当前不在投稿期间，不能编辑投稿')
      }

      const next = poolUpdatePhoto(
        ctx.pool,
        ctx.now,
        found.gallery.id,
        found.photo.id,
        prepared === undefined
          ? { desc: payload.desc }
          : {
              desc: payload.desc,
              src: prepared.src,
              width: prepared.width,
              height: prepared.height,
              average_color: prepared.average_color,
              preview_url: prepared.preview_url,
              has_hdr_optimized: prepared.has_hdr_optimized,
            },
      )
      return {
        pool: next.pool,
        result: publicPhotoDto({
          pool: next.pool,
          gallery: next.gallery,
          photo: next.photo,
          env: ctx.env, instance_hash: ctx.instance_hash,
        }),
      }
    },
  }),

  cancelSubmission: defineMutation({
    schema: SubmissionCancelSchema,
    admin: false,
    commit: (ctx, payload) => {
      const member = findMemberByQQ(ctx.pool, asQQNumber(payload.qq_num))
      const found = findPhoto(ctx.pool, toPhotoID(payload.photo_id))
      ensurePhotoAuthor(found.photo, Number(member.id))
      if (!galleryCanSubmission(ctx.now, found.gallery)) {
        throw forbidden('当前不在投稿期间，不能取消投稿')
      }

      const result = publicPhotoDto({
        pool: ctx.pool,
        gallery: found.gallery,
        photo: found.photo,
        env: ctx.env, instance_hash: ctx.instance_hash,
      })
      const next = poolRemoveSubmission(
        ctx.pool,
        ctx.now,
        found.gallery.id,
        member.id,
        found.photo.id,
      )
      return { pool: next.pool, result }
    },
  }),

  vote: defineMutation({
    schema: VoteSchema,
    admin: false,
    commit: (ctx, payload) => {
      const member = findMemberByQQ(ctx.pool, asQQNumber(payload.qq_num))
      const next = poolSubmitVotes(
        ctx.pool,
        ctx.now,
        toGalleryID(payload.gallery_id),
        member.id,
        payload.photo_ids.map(toPhotoID),
      )
      return {
        pool: next.pool,
        result: next.votes.map((vote) => voteDto(next.gallery, vote)),
      }
    },
  }),

  adminUpdateInstanceConfig: defineMutation({
    schema: InstanceConfigUpdatePayloadSchema,
    admin: true,
    commit: (ctx, payload) => {
      const next_config = mergeInstanceConfig(ctx.config, payload)
      assertInstanceConfigWithinHardLimit(
        next_config,
        ctx.env.http_body_hard_limit_bytes,
      )
      return {
        pool: ctx.pool,
        result: next_config,
        instance_config: next_config,
      }
    },
  }),

  adminCreateGallery: defineMutation({
    schema: GalleryCreateSchema,
    admin: true,
    commit: (ctx, payload) => {
      const next = poolCreateGallery(ctx.pool, ctx.now, {
        name: payload.name,
        index: payload.index,
        vote_limit: payload.vote_limit,
        event_start: toDate(payload.event_start),
        submission_expire: toDate(payload.submission_expire),
        event_end: toDate(payload.event_end),
      })
      return {
        pool: next.pool,
        result: galleryDto({
          pool: next.pool,
          gallery: next.gallery,
          env: ctx.env, instance_hash: ctx.instance_hash,
          now: ctx.now,
        }),
      }
    },
  }),

  adminUpdateGallery: defineMutation({
    schema: GalleryUpdateSchema.extend({ gallery_id: idSchema }).strict(),
    admin: true,
    commit: (ctx, payload) => {
      const { gallery_id, ...rest } = payload
      const next = poolUpdateGallery(ctx.pool, ctx.now, toGalleryID(gallery_id), {
        ...(rest.name === undefined ? {} : { name: rest.name }),
        ...(rest.index === undefined ? {} : { index: rest.index }),
        ...(rest.vote_limit === undefined ? {} : { vote_limit: rest.vote_limit }),
        ...(rest.event_start === undefined ? {} : { event_start: toDate(rest.event_start) }),
        ...(rest.submission_expire === undefined
          ? {}
          : { submission_expire: toDate(rest.submission_expire) }),
        ...(rest.event_end === undefined ? {} : { event_end: toDate(rest.event_end) }),
      })
      return {
        pool: next.pool,
        result: galleryDto({
          pool: next.pool,
          gallery: next.gallery,
          env: ctx.env, instance_hash: ctx.instance_hash,
          now: ctx.now,
        }),
      }
    },
  }),

  adminRemoveGallery: defineMutation({
    schema: GalleryIDPayloadSchema,
    admin: true,
    commit: (ctx, payload) => {
      const gallery = findGallery(ctx.pool, toGalleryID(payload.gallery_id))
      const result = galleryDto({
        pool: ctx.pool,
        gallery,
        env: ctx.env, instance_hash: ctx.instance_hash,
        now: ctx.now,
      })
      return {
        pool: poolRemoveGallery(ctx.pool, gallery.id).pool,
        result,
      }
    },
  }),

  adminCreateMember: defineMutation({
    schema: MemberCreateSchema,
    admin: true,
    prepare: async (ctx, payload) => {
      const qq_num = asQQNumber(payload.qq_num)
      if (ctx.pool.members.has(qq_num)) {
        throw conflict(`成员(QQ=${payload.qq_num})已存在`)
      }
      const allocated = await ctx.innerMutate('allocateId', {})
      if (typeof allocated !== 'number') {
        throw new Error('allocateId 返回了非法 ID')
      }
      return ctx.prepareAvatar({
        member_id: asMemberID(allocated),
        temp_id: payload.avatar_temp_id,
      })
    },
    commit: (ctx, payload, avatar) => {
      const next = poolCreateMemberReserved(ctx.pool, ctx.now, {
        id: avatar.member_id,
        qq_num: payload.qq_num,
        name: payload.name,
        avatar_src: avatar.avatar_src,
      })
      return {
        pool: next.pool,
        result: memberDto(next.member, ctx.env, ctx.instance_hash),
      }
    },
  }),

  adminUpdateMember: defineMutation({
    schema: MemberUpdateSchema.extend({ member_id: idSchema }).strict(),
    admin: true,
    prepare: async (ctx, payload) => {
      if (payload.avatar_temp_id === undefined) {
        return undefined
      }
      const member = findMemberById(ctx.pool, asMemberID(payload.member_id))
      return ctx.prepareAvatar({
        member_id: member.id,
        temp_id: payload.avatar_temp_id,
      })
    },
    commit: (ctx, payload, avatar) => {
      const member = findMemberById(ctx.pool, asMemberID(payload.member_id))
      const next = poolUpdateMember(ctx.pool, ctx.now, member.id, {
        ...(payload.name === undefined ? {} : { name: payload.name }),
        ...(avatar === undefined ? {} : { avatar_src: avatar.avatar_src }),
      })
      return {
        pool: next.pool,
        result: memberDto(next.member, ctx.env, ctx.instance_hash),
      }
    },
  }),

  adminRemoveMember: defineMutation({
    schema: MemberIDPayloadSchema,
    admin: true,
    commit: (ctx, payload) => {
      const member = findMemberById(ctx.pool, asMemberID(payload.member_id))
      const result = memberDto(member, ctx.env, ctx.instance_hash)
      const next = poolDeleteMember(ctx.pool, member.id)
      return { pool: next.pool, result }
    },
  }),

  adminClearMemberGalleryVotes: defineMutation({
    schema: MemberGalleryPayloadSchema,
    admin: true,
    commit: (ctx, payload) => {
      const next = poolClearMemberGalleryVotes(
        ctx.pool,
        ctx.now,
        toGalleryID(payload.gallery_id),
        asMemberID(payload.member_id),
      )
      return {
        pool: next.pool,
        result: next.removed.map((vote) => voteDto(next.gallery, vote)),
      }
    },
  }),

  adminCreatePhoto: defineMutation({
    schema: PhotoCreateSchema,
    admin: true,
    prepare: async (ctx, payload) => {
      const member_id = asMemberID(payload.member_id)
      const gallery = findGallery(ctx.pool, toGalleryID(payload.gallery_id))
      findMemberById(ctx.pool, member_id)
      if (memberHasSubmitted(gallery, member_id)) {
        throw conflict('该成员在这个相册已经有投稿了')
      }

      const allocated = await ctx.innerMutate('allocateId', {})
      if (typeof allocated !== 'number') {
        throw new Error('allocateId 返回了非法 ID')
      }
      return ctx.preparePhoto({
        photo_id: toPhotoID(allocated),
        temp_id: payload.temp_id,
        desc: payload.desc,
        index: payload.index,
        member_id,
        gallery_id: gallery.id,
      })
    },
    commit: (ctx, payload, prepared) => {
      const member_id = asMemberID(payload.member_id)
      const gallery = findGallery(ctx.pool, toGalleryID(payload.gallery_id))
      findMemberById(ctx.pool, member_id)
      if (memberHasSubmitted(gallery, member_id)) {
        throw conflict('该成员在这个相册已经有投稿了')
      }

      const next = poolAddPhotoReserved(ctx.pool, ctx.now, gallery.id, prepared)
      return {
        pool: next.pool,
        result: photoDto({
          pool: next.pool,
          gallery: next.gallery,
          photo: next.photo,
          env: ctx.env, instance_hash: ctx.instance_hash,
        }),
      }
    },
  }),

  adminUpdatePhoto: defineMutation({
    schema: PhotoUpdateSchema.extend({
      photo_id: idSchema,
    }).strict(),
    admin: true,
    prepare: async (ctx, payload) => {
      if (payload.temp_id === undefined) {
        return undefined
      }
      const found = findPhoto(ctx.pool, toPhotoID(payload.photo_id))
      return ctx.preparePhoto({
        photo_id: found.photo.id,
        temp_id: payload.temp_id,
        desc: payload.desc ?? found.photo.desc,
        index: payload.index ?? found.photo.index,
        member_id: payload.member_id === undefined
          ? found.photo.member_id
          : asMemberID(payload.member_id),
        gallery_id: found.gallery.id,
      })
    },
    commit: (ctx, payload, prepared) => {
      const found = findPhoto(ctx.pool, toPhotoID(payload.photo_id))
      const next = poolUpdatePhoto(
        ctx.pool,
        ctx.now,
        found.gallery.id,
        found.photo.id,
        prepared === undefined
          ? {
              desc: payload.desc,
              index: payload.index,
              member_id: payload.member_id === undefined
                ? undefined
                : asMemberID(payload.member_id),
            }
          : {
              desc: payload.desc,
              index: payload.index,
              member_id: payload.member_id === undefined
                ? undefined
                : asMemberID(payload.member_id),
              src: prepared.src,
              width: prepared.width,
              height: prepared.height,
              average_color: prepared.average_color,
              preview_url: prepared.preview_url,
              has_hdr_optimized: prepared.has_hdr_optimized,
            },
      )
      return {
        pool: next.pool,
        result: photoDto({
          pool: next.pool,
          gallery: next.gallery,
          photo: next.photo,
          env: ctx.env, instance_hash: ctx.instance_hash,
        }),
      }
    },
  }),

  adminRemovePhoto: defineMutation({
    schema: z.object({ photo_id: idSchema }),
    admin: true,
    commit: (ctx, payload) => {
      const found = findPhoto(ctx.pool, toPhotoID(payload.photo_id))
      const result = photoDto({
        pool: ctx.pool,
        gallery: found.gallery,
        photo: found.photo,
        env: ctx.env, instance_hash: ctx.instance_hash,
      })
      const next = poolRemovePhoto(
        ctx.pool,
        ctx.now,
        found.gallery.id,
        found.photo.id,
      )
      return { pool: next.pool, result }
    },
  }),

  adminSortPhotos: defineMutation({
    schema: PhotoSortSchema,
    admin: true,
    commit: (ctx, payload) => {
      const next = poolSortPhotos(
        ctx.pool,
        ctx.now,
        toGalleryID(payload.gallery_id),
        payload.photo_ids.map(toPhotoID),
      )
      return {
        pool: next.pool,
        result: galleryDto({
          pool: next.pool,
          gallery: next.gallery,
          env: ctx.env, instance_hash: ctx.instance_hash,
          now: ctx.now,
        }),
      }
    },
  }),

  adminRefreshThumb: defineMutation({
    schema: PhotoIDPayloadSchema,
    admin: true,
    prepare: async (ctx, payload) => {
      const found = findPhoto(ctx.pool, toPhotoID(payload.photo_id))
      if ((found.photo.processing_status ?? 'READY') !== 'READY' &&
          (found.photo.processing_failures ?? 0) < PHOTO_PROCESSING_FAILURE_LIMIT) {
        throw conflict('相片正在处理中')
      }
      const { id, src } = found.photo
      const has_hdr_optimized = await ctx.refreshThumb(src)
      return { src, has_hdr_optimized, preview: await ctx.preview(id, src) }
    },
    commit: (ctx, payload, { src, has_hdr_optimized, preview }) => {
      const found = findPhoto(ctx.pool, toPhotoID(payload.photo_id))
      if (src !== found.photo.src) {
        throw conflict('相片已更换')
      }
      const next = has_hdr_optimized === found.photo.has_hdr_optimized &&
          (found.photo.processing_status ?? 'READY') === 'READY' &&
          (!preview || preview.preview_url === found.photo.preview_url)
        ? { pool: ctx.pool, photo: found.photo }
        : poolUpdatePhoto(ctx.pool, ctx.now, found.gallery.id, found.photo.id, {
            ...preview, has_hdr_optimized, processing_status: 'READY', processing_failures: 0,
          })
      return {
        pool: next.pool,
        result: {
          src: next.photo.src,
          thumb: photoThumbFilename(next.photo.src),
          has_hdr_optimized: next.photo.has_hdr_optimized,
        },
      }
    },
  }),

  adminRefreshAvatar: defineMutation({
    schema: MemberIDPayloadSchema,
    admin: true,
    prepare: async (ctx, payload) => {
      const member = findMemberById(ctx.pool, asMemberID(payload.member_id))
      await ctx.refreshAvatar(member.avatar_src)
    },
    commit: (ctx, payload) => {
      const member = findMemberById(ctx.pool, asMemberID(payload.member_id))
      return {
        pool: ctx.pool,
        result: {
          avatar_src: member.avatar_src,
          avatar_thumb: avatarThumbFilename(member.avatar_src),
        },
      }
    },
  }),

}

for (const key of Object.keys(queries)) {
  if (Object.prototype.hasOwnProperty.call(mutations, key)) {
    throw new Error(`query/mutation 名称冲突: ${key}`)
  }
}

const admin_names = [
  ...Object.entries(queries)
    .filter(([, definition]) => definition.admin)
    .map(([name]) => name),
  ...Object.entries(mutations)
    .filter(([, definition]) => definition.admin)
    .map(([name]) => name),
]

export const __queries_list = queries
export const __mutations_list = mutations
export const __admin_list = Object.freeze(admin_names)

export type QueryName = keyof typeof queries
export type MutationName = keyof typeof mutations
export type MutationResult<K extends MutationName> = ReturnType<
  (typeof mutations)[K]['commit']
>['result']

// Keep these imports referenced for external type users.
export type {
  GalleryDTO,
  MemberDTO,
  PhotoDTO,
  PublicHomeDTO,
  VoteDTO,
}

export function emptyPool(): Pool {
  return poolCreateEmpty()
}

// Validate that ids in action payloads point at existing entities early enough
// for mutations that would otherwise allocate files first.
export function assertGalleryExists(pool: Pool, gallery_id: number): Gallery {
  return findGallery(pool, toGalleryID(gallery_id))
}

export function assertMemberExists(pool: Pool, member_id: number) {
  return findMemberById(pool, asMemberID(member_id))
}

export function assertPhotoExists(pool: Pool, photo_id: number) {
  return findPhoto(pool, toPhotoID(photo_id))
}

export function assertSubmissionExists(
  pool: Pool,
  member_id: number,
  gallery_id: number,
): Photo {
  const gallery = findGallery(pool, toGalleryID(gallery_id))
  const photo = findSubmissionPhoto(gallery, member_id)
  if (photo === undefined) {
    throw notFound('该成员在这个相册没有投稿')
  }
  return photo
}

export function assertCanSubmit(gallery: Gallery, now: Date): void {
  if (!galleryCanSubmission(now, gallery)) {
    throw forbidden('当前不在投稿期间')
  }
}

export function assertBadRequest(message: string): never {
  throw badRequest(message)
}
