/**
 * 上传前视频预处理：用 ffmpeg 去掉所有元数据（AI 工具标记 / C2PA 内容凭证 / 原始设备与创建时间等）
 * 并干净重编码，得到一份全新指纹、无溯源信息的视频，避免各平台按元数据/文件哈希判重或识别。
 * 走本机 ffmpeg（重活在本机干、成品才喂给平台）。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export interface CleanResult {
  ok: boolean
  path: string // 处理成功=新文件；失败=原路径（不阻断上传）
  note: string
}

/**
 * @param strong 增强去重：轻微裁边 + 微调亮度/饱和，破感知哈希（可能极轻微画质变化）；默认只去元数据+重编码，画面不变。
 */
export function processVideo(inputPath: string, strong = false): Promise<CleanResult> {
  return new Promise((resolve) => {
    if (!existsSync(inputPath)) return resolve({ ok: false, path: inputPath, note: '源视频不存在' })
    const out = path.join(os.tmpdir(), `domfilter-clean-${Date.now()}.mp4`)
    const vf = strong ? 'crop=iw-4:ih-4:2:2,eq=brightness=0.02:saturation=1.03' : null
    const args = [
      '-i', inputPath,
      '-map_metadata', '-1', // 去全局元数据
      '-map_chapters', '-1', // 去章节
      '-fflags', '+bitexact', // 不写 ffmpeg/编码器版本等标记
      '-flags:v', '+bitexact',
      '-flags:a', '+bitexact',
      ...(vf ? ['-vf', vf] : []),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', // 重编码 → 全新比特流/文件指纹
      '-c:a', 'aac', '-b:a', '128k',
      '-movflags', '+faststart',
      '-y', out,
    ]
    let done = false
    const finish = (r: CleanResult) => {
      if (done) return
      done = true
      resolve(r)
    }
    const child = spawn('ffmpeg', args, { stdio: 'ignore' })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish({ ok: false, path: inputPath, note: '处理超时，用原视频' })
    }, 15 * 60 * 1000)
    child.on('error', (e) => {
      clearTimeout(timer)
      const missing = (e as NodeJS.ErrnoException).code === 'ENOENT'
      finish({ ok: false, path: inputPath, note: missing ? 'ffmpeg 未安装，跳过处理' : `处理失败：${e.message}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0 && existsSync(out)) {
        finish({ ok: true, path: out, note: strong ? '已去元数据+重编码+轻微改画面' : '已去元数据+干净重编码' })
      } else {
        finish({ ok: false, path: inputPath, note: `处理失败(code ${code})，用原视频` })
      }
    })
  })
}
