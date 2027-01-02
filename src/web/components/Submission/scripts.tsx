import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { cancelSubmission, confirmMember, fetchMemberView } from 'api/client-pool'

import s from './scripts.module.scss'

import { componentScript, script, select, Script, Select, Content, useSubmissionStore, jumpScript, _EVENT_, scriptAdvance, TextContentEffect, textContentEffectTotalTime, ScriptPlayerSelects, RenderContent } from './'

import WaitingInputFrame from 'components/ConfirmQQ/WaitingInputFrame'
import { Signal, timeout } from 'vait'
import { LoadingMask } from 'components/LoadingMask'
import PhotoCreateOrEdit from './PhotoCreateOrEdit'
import SubmittedPhotoCard from './SubmittedPhotoCard'
import ThanksCelebration from './ThanksCelebration'
import { THANKS_IMAGE_FALLBACK, getPreloadedThanksImage, preloadThanksImage } from './thanks-image'

import image_同装同装 from '../../assets/同装 同装.png'
import { getClientPoolState } from 'pool/store'
import { memberMap } from 'pool/selectors'
import { toPhotoView, type GalleryView, type PhotoView } from 'pool/view'
import { thunkify } from 'ramda'
import { dateDiffInDays, isInvalidDate, isNextMonth, isNextWeek, monthDiff, stringifyWeekDay } from 'utils/date'
import { signal_critical_error } from 'signals'
import { useLocation, useNavigate } from 'react-router-dom'
import { playTextBlip } from '@/utils/text-audio'
import { playThanksPopperSound } from 'utils/access-audio'
import Spinner from '../Spinner'

type InitArgs = {
  gallery_photo_count: number
  submission_expire: GalleryView['submission_expire']
}

export function init(init_args : InitArgs) {
  function RequestInputQQNumber(p: { loginSuccess: (qq_num: string) => Promise<void> }) {
    const [ failure, setFailure ] = useState<Error | null>(null)
    const [ loading, setLoading ] = useState(false)

    return (
      <div style={{ position: 'relative', height: '100px', display: 'flex', justifyContent: 'center', alignItems: 'center', flexDirection: 'column' }}>
        <div style={{ width: '200px' }}>
          <WaitingInputFrame
            initFocus={false}
            isFailure={Boolean(failure)}
            disabled={loading}
            placeholder="输入你的 QQ 号"
            handleInputChange={() => setFailure(null)}
            handlesubmitDetect={async (qq_num) => {
              setLoading(true)
              try {
                const [confirmResult] = await Promise.all([confirmMember(Number(qq_num)), timeout(1500)])
                if (confirmResult) {
                  useSubmissionStore.setState({ qq_num })
                  await p.loginSuccess(qq_num)
                } else {
                  setFailure(new Error('朋友，你这个Q号不对，再看看？'))
                }
              } catch (error) {
                setFailure(error instanceof Error ? error : new Error(String(error)))
              } finally {
                setLoading(false)
              }
            }}
          />
        </div>
        { failure && failure.message }
        {loading && <LoadingMask />}
      </div>
    )
  }

  const script_iMistake = (): Script => {
    return script('哦哦不好意思搞错了，感谢参加！', [
      select('下次注意点，不要又忘了',
        script('好的！', [])
      ),
      select('话说，我想修改一下投稿，可以吗？', script_PhotoCreateOrEditWithTitle('当然可以！', 'EDIT', true)),
      select_我其实是想取消投稿
    ])
  }

  const script_iamJoinAfter = (PresetContent: Content): Script => {
    return script(PresetContent, [
      select('那我参加', submissionCheckingScript()),
      select('那好吧，我就随便看看', script_听说你在下周会来参加投票()),
    ])
  }

  const script_碎纸机测试 = (): Script => componentScript([], () => {
    const { photo, qq_num } = useSubmissionStore.getState()
    const navigate = useNavigate()
    const location = useLocation()
    // 只跳一次：Explore 换台离开后只是被 <Activity> 藏起来，回来时 effect 会再跑一遍，不能再进一次碎纸机
    const entered = useRef(false)

    useEffect(() => {
      if (!photo || !qq_num || entered.current) {
        return
      }
      entered.current = true
      navigate('/explore/cancelSubmission', {
        replace: true,
        state: {
          photo,
          qq_num: Number(qq_num),
          return_to: location.pathname,
          test: true,
        },
      })
    }, [location.pathname, navigate, photo, qq_num])

    return <div>正在进入碎纸机测试...</div>
  })

  const submissionCheckingScript = (exists_text: string = '你这不是已经投稿了吗？'): Script => {
    const { photo } = useSubmissionStore.getState()
    if (photo) {
      // 已经投稿了
      const selects = [
        select('哦，我其实想修改的', script_PhotoCreateOrEditWithTitle('当然可以修改！', 'EDIT', true)),
        select_我其实是想取消投稿,
      ]
      if (import.meta.env.DEV) {
        selects.push(select('[DEV] 播放碎纸机测试', script_碎纸机测试()))
      }
      return componentScript(selects, () => {
        return (
          <>
            <div style={{ marginBottom: '20px' }}>{exists_text}</div>
            <SubmittedPhotoCard photo={photo} />
          </>
        )
      })
    } else {
      return componentScript([], ({ changeScript }) => {
        return <PhotoCreateOrEdit onUpdateDone={(_photo, reveal) => {
          changeScript(script_大感谢(reveal))
        }} />
      })
    }
  }

  // 新相片由 SSE 推到瀑布流，贴上来的动画也由它触发（见 Gallery 的 usePhotoPresence），这里只显示感谢图。
  // reveal 在彩炮真正喷出的 animationstart 释放延迟上墙；不另设固定定时器。
  const script_大感谢 = (reveal?: () => void) => {
    return {
      ...componentScript([], () => {
        const [celebration_id, setCelebrationId] = useState(0)
        const revealed = useRef(false)
        const onCelebrationStart = () => {
          if (revealed.current) return
          revealed.current = true
          reveal?.()
        }
        return (
          <>
            <img
              className={s.ThanksImage}
              src={getPreloadedThanksImage() ?? THANKS_IMAGE_FALLBACK}
              alt="大感谢"
              width={1152}
              height={864}
              data-thanks-image
              onAnimationStart={() => {
                playThanksPopperSound()
                setCelebrationId(id => id + 1)
                onCelebrationStart()
              }}
              onError={onCelebrationStart}
            />
            {celebration_id > 0 && <ThanksCelebration key={celebration_id} />}
          </>
        )
      }),
      bare: true,
    }
  }

  const script_PhotoCreateOrEditWithTitle = (title: string, type: 'CREATE' | 'EDIT', immediately = false) => componentScript([], ({ changeScript }) => {
    const [show_form, showForm] = useState(false)
    useEffect(() => {
      if (immediately == false) {
        const handler = setTimeout(() => {
          showForm(true)
        }, textContentEffectTotalTime(300 + 500, title))
        return () => clearTimeout(handler)
      }
    }, [])
    return <>
      <div style={{ marginBottom: '20px' }}>
        <TextContentEffect textContent={title} showContentWaittime={immediately ? 0 : 300} />
      </div>
      {
        (show_form || immediately) && (
          <PhotoCreateOrEdit onUpdateDone={(_photo, reveal) => {
            changeScript(script_大感谢(reveal))
          }} />
        )
      }
    </>
  })

  const script_撤回确认 = () => {
    const timeline = {
      '什么？！你想取消投稿？': 500,
      get '撤回没逼品'() {
        return textContentEffectTotalTime(
          timeline['什么？！你想取消投稿？'],
          '什么？！你想取消投稿？'
        )
      },
      get '额好吧'() {
        return textContentEffectTotalTime(
          timeline['撤回没逼品'],
          '撤回没逼品',
          500
        )
      },
      get 'delete_line'() {
        playTextBlip('X')
        return timeline['额好吧'] + 1000
      },
      get '可以的'() {
        return timeline['delete_line'] + 1000
      },
      get show_picture() {
        return 1000 + textContentEffectTotalTime(
          timeline['可以的'],
          '额，好吧。可以取消的，你确定真的要这样做吗？'
        )
      },
      get select_waittime() {
        return 1000 + timeline['show_picture']
      }
    }

    return scriptAdvance({
      show_select_timeout: 0,
      selects: [
      ],
      Content: ({ changeScript }) => {
        const navigate = useNavigate()
        const location = useLocation()
        const [delete_line, setDeleteLine] = useState(false)
        useEffect(() => {
          const handler = setTimeout(() => {
            setDeleteLine(true)
          }, timeline.delete_line)
          return () => clearTimeout(handler)
        }, [])

        const selects = useMemo(() => (
          [
            select('是，取消掉吧', script(RemovingSubmission, [])),
            select('否，不要取消', script('你逗我玩是吧？', [
              select('我真的想参加', jumpScript(submissionCheckingScript, ['要做什么'])),
              select('我只是随便看看', script('呃呃呃......', []))
            ]))
          ]
        ), [])

        const { photo, qq_num } = useSubmissionStore.getState()

        const [show_photo, showPhoto] = useState(false)
        useEffect(() => {
          const handler = setTimeout(thunkify(showPhoto)(true), timeline['show_picture'])
          return () => clearTimeout(handler)
        }, [])

        function RemovingSubmission() {
          const [removing, setRemoving] = useState(true)
          // 只跳一次：Explore 换台离开（比如点头像去成员页）后只是被 <Activity> 藏起来，回来时这个 effect 会再跑一遍。
          // 不拦住的话会带着已经删掉的相片再进一次碎纸机，服务端回“相片不存在”
          const entered = useRef(false)

          useEffect(() => {
            if (photo && qq_num && !entered.current) {
              entered.current = true
              Signal.once(_EVENT_.canceled, () => {
                setTimeout(() => {
                  setRemoving(false)
                }, 2000)
              })
              navigate('/explore/cancelSubmission', {
                replace: true,
                state: {
                  photo,
                  qq_num: Number(qq_num),
                  return_to: location.pathname,
                },
              })
            }
          }, [])

          const removed_selects = [
            select('你干得好啊。', script('同装摄影大赛，来去自由！', [])),
            select_我说说的你怎么就当真了()
          ]

          return (
            removing ? <Spinner audioVolume={0} /> : (
              <>
                <div>
                  <TextContentEffect
                    textContent="投稿已撤回"
                    showContentWaittime={1000}
                  />
                </div>
                <ScriptPlayerSelects
                  selects={removed_selects}
                  waittime={2000}
                  onClickSelect={(i) => { changeScript(removed_selects[i].next_script) }}
                  changeScript={changeScript}
                />
              </>
            )
          )
        }

        const confirm_node = (
          <div style={{ position: 'relative' }}>
            <ScriptPlayerSelects
              selects={selects}
              waittime={timeline.select_waittime}
              onClickSelect={i => {
                changeScript(selects[i].next_script)
              }}
              changeScript={changeScript}
            />
          </div>
        )

        return (
          <>
            <div>
              <TextContentEffect
                textContent="什么？！你想取消投稿？"
                showContentWaittime={timeline['什么？！你想取消投稿？']}
              />
            </div>
            <div>
              <TextContentEffect
                textContent="撤回没逼品"
                interval={500}
                hideClassName={s.CancelSubmissionEffectCharHide}
                showClassName={[s.CancelSubmissionEffectCharShow, delete_line ? s.DeleteLine : ''].join(' ')}
                showContentWaittime={timeline['撤回没逼品']}
              />
            </div>

            <div>
              <TextContentEffect
                textContent="额，好吧。可以取消的，你确定真的要这样做吗？"
                showContentWaittime={timeline['可以的']}
              />
            </div>

            <div style={show_photo ? {
              marginTop: '20px'
            } : {
              overflow: 'hidden',
              height: '0px'
            }}>
              {
                photo && (
                  <div data-cancel-photo>
                    <SubmittedPhotoCard photo={photo} />
                  </div>
                )
              }
            </div>

            {confirm_node}

            <style>{`

            `}</style>
          </>
        )
      },
    })
  }
  const select_我说说的你怎么就当真了 = () => select('我说说的你怎么就当真了？', componentScript([], ({ changeScript }) => {
    const form = useMemo(() => script_PhotoCreateOrEditWithTitle('好吧，那你就再重新投稿咯', 'CREATE'), [])
    useEffect(() => {
      useSubmissionStore.setState({ photo: null })
    }, [])

    return (
      <>
        <RenderContent
          Content={form.Content}
          changeScript={changeScript}
          showContentWaittime={0}
        />
      </>
    )
  }))

  const select_我其实是想取消投稿 = select('我其实是想取消投稿......', script_撤回确认())

  const script_同装同装 = componentScript([], () => {
    return <>
      <img src={image_同装同装} style={{ margin: 'auto', display: 'block', height: '120px' }} />
    </>
  })

  function computeExpectTime(submission_expire: null | GalleryView['submission_expire']): null | string {
    if (submission_expire === null) {
      throw new Error('computeExpectTime failure: submission_expire is null')
    } else {
      const submission_expire_date = new Date(submission_expire)
      const current_date = new Date
      if (isInvalidDate(submission_expire_date)) {
        throw new Error(`computeExpectTime failure: submission_expire('${submission_expire}') is invalid date`)
      } else if (current_date > submission_expire_date) {
        return null
      } else {
        const day = dateDiffInDays(current_date, submission_expire_date)
        if (day === 1) {
          return '明天'
        } else if (day === 2) {
          return '后天'
        } else if (isNextWeek(current_date, submission_expire_date)) {
          const week_day = submission_expire_date.getDay()
          return `下${stringifyWeekDay(week_day)}`
        } else if (isNextMonth(current_date, submission_expire_date)) {
          const d = submission_expire_date.getDate()
          return `下个月${d}号`
        } else {
          const m = monthDiff(current_date, submission_expire_date)
          if (m === 0) {
            return `${day}天后`
          } else {
            return `${m}个月后`
          }
        }
      }
    }
  }

  const script_听说你在下周会来参加投票 = (): Script => {
    function tips(): string {
      const expect_time = computeExpectTime(init_args.submission_expire)
      if (expect_time === null) {
        return '听说投票活动已经开始了，而你还没有刷新页面'
      } else {
        return `听说你在${expect_time}会来参加投票`
      }
    }
    try {
      return {
        ...script(tips(), [
          select('是', script_同装同装),
          select('我只是凑巧路过......', script('额额额......', [])),
        ]),
        show_content_waittime: 500
      }
    } catch (err) {
      signal_critical_error.trigger(`${err}`)
      throw err
    }
  }

  // return script_撤回确认

  return (
    function initScript(): Script {
      async function updateMySubmission() {
        const { gallery_id, qq_num } = useSubmissionStore.getState()
        if ((gallery_id === null) || (qq_num === null)) {
          signal_critical_error.trigger(`gallery_id(${gallery_id}) 或者 qq_num${qq_num} 为 null`)
          return undefined
        }

        const member_view = await fetchMemberView(Number(qq_num))
        const pool_state = getClientPoolState()
        if (pool_state.status !== 'ready') {
          throw new Error('ClientPool 尚未加载完成')
        }
        if (member_view.active_gallery_id !== gallery_id) {
          throw new Error('当前活动已变更，请刷新页面')
        }
        // SSE 可能落后于成员查询，不能把尚未上墙的稿件当成可新投稿。
        const submitted = member_view.submitted_photo
        const my_submission = submitted === null ? null : toPhotoView(
          pool_state.pool, gallery_id, { ...submitted, member_id: null }, memberMap(pool_state.pool), member_view,
        )
        useSubmissionStore.setState({ photo: my_submission })
        return my_submission
      }

      const select_是的吧我要参加 = (): Select => (
        select('是的吧我要参加', componentScript([], ({ changeScript }) => {
          useEffect(() => {
            void preloadThanksImage()
          }, [])
          return (
            <RequestInputQQNumber loginSuccess={async () => {
              const my_submission = await updateMySubmission()
              if (my_submission !== undefined) {
                changeScript(
                  submissionCheckingScript()
                )
              }
            }} />
          )
        }))
      )
      const select_啊我参加了啊 = (): Select => (
        select('啊？我参加了啊', componentScript([], ({ changeScript }) => {
          const [show_input, showInput] = useState(false)
          const title = '不可能，别骗我了，你拿出证明啊'
          const title_waittime = 300
          useEffect(() => {
            const handler = setTimeout(() => {
              showInput(true)
            }, 300 + textContentEffectTotalTime(title_waittime, title))
            return () => clearTimeout(handler)
          }, [])
          return (
            <>
              <TextContentEffect textContent={title} showContentWaittime={title_waittime} />
              { show_input && (
                <RequestInputQQNumber loginSuccess={async () => {
                  const my_submission = await updateMySubmission()
                  if (my_submission) {
                    changeScript(
                      script_iMistake()
                    )
                  } else if (my_submission === null) {
                    changeScript(
                      script_iamJoinAfter('你根本没有参加，骗我。')
                    )
                  }
                }} />
              )}
            </>
          )
        }))
      )

      if (init_args.gallery_photo_count === 0) {
        return scriptAdvance({
          // 首次文案没有用户手势，AudioContext 还不能可靠播放逐字音效，
          // 因此第一面整体使用 instant，文案和选项都瞬间显示。
          Content: '听说你是第一个参加摄影大赛的',
          instant: true,
          show_content_waittime: 0,
          show_select_timeout: 0,
          selects: [
            select_是的吧我要参加(),
            select('否，我不想参加', script_听说你在下周会来参加投票())
          ]
        })
      } else {
        return scriptAdvance({
          // 首次文案没有用户手势，AudioContext 还不能可靠播放逐字音效，
          // 因此第一面整体使用 instant，文案和选项都瞬间显示。
          Content: '听说你要参加摄影大赛',
          instant: true,
          show_content_waittime: 0,
          show_select_timeout: 0,
          selects: [
            select_是的吧我要参加(),
            select('否，我不想参加', script_听说你在下周会来参加投票()),
            select_啊我参加了啊()
          ]
        })
      }

    }
  )
}

export default () => <></>
