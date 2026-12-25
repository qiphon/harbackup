package com.qiphon.autobackup.permissions

import android.app.Activity
import android.app.Dialog
import android.graphics.Color
import android.media.MediaPlayer
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.Button
import android.widget.FrameLayout
import android.widget.MediaController
import android.widget.ProgressBar
import android.widget.VideoView

/** Play inside the app, using only the ticketed loopback stream. */
internal class DriveVideoDialog(host: Activity, url: String, private val position: Int) :
    Dialog(host, android.R.style.Theme_Material_NoActionBar) {
    private val uri = Uri.parse(url).also {
        require(it.scheme == "http" && it.host == "127.0.0.1" && it.port in 1..65535)
    }
    private val video = VideoView(context)
    private val controls = MediaController(context)
    private val spinner = ProgressBar(context)
    private val timeout = Runnable { finishWith("timeout") }
    var failure: String? = null
        private set

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val frame = FrameLayout(context).apply {
            fitsSystemWindows = true
            setBackgroundColor(Color.BLACK)
        }
        frame.addView(video, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT, Gravity.CENTER))
        frame.addView(spinner, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.CENTER))
        frame.addView(Button(context).apply {
            text = "关闭预览"
            setOnClickListener { dismiss() }
        }, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.TOP or Gravity.END))
        setContentView(frame)
        video.setMediaController(controls)
        video.setOnPreparedListener {
            buffering(false)
            if (position in 1 until it.duration) video.seekTo(position)
            video.start()
        }
        video.setOnInfoListener { _, what, _ ->
            when (what) {
                MediaPlayer.MEDIA_INFO_BUFFERING_START -> buffering(true)
                MediaPlayer.MEDIA_INFO_BUFFERING_END,
                MediaPlayer.MEDIA_INFO_VIDEO_RENDERING_START -> buffering(false)
            }
            false
        }
        video.setOnErrorListener { _, _, extra ->
            finishWith(when (extra) {
                MediaPlayer.MEDIA_ERROR_UNSUPPORTED, MediaPlayer.MEDIA_ERROR_MALFORMED -> "decode"
                MediaPlayer.MEDIA_ERROR_TIMED_OUT -> "timeout"
                else -> "read"
            })
            true
        }
        video.setVideoURI(uri)
        buffering(true)
    }

    private fun buffering(active: Boolean) {
        spinner.visibility = if (active) View.VISIBLE else View.GONE
        video.removeCallbacks(timeout)
        if (active) video.postDelayed(timeout, 45_000)
    }

    private fun finishWith(reason: String) {
        failure = reason
        dismiss()
    }

    override fun onStop() {
        video.removeCallbacks(timeout)
        controls.hide()
        video.stopPlayback()
        super.onStop()
    }
}
