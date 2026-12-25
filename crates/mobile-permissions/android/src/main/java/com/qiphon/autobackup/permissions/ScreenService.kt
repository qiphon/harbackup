package com.qiphon.autobackup.permissions

import android.app.*
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.*
import android.util.Base64
import java.io.ByteArrayOutputStream

class ScreenService : Service() {
    companion object {
        @Volatile var latest: String? = null
        @Volatile var ended = true
    }
    private val thread = HandlerThread("LAN screen")
    private var projection: MediaProjection? = null
    private var virtual: VirtualDisplay? = null
    private var reader: ImageReader? = null
    private var last = 0L
    private var bitmap: Bitmap? = null
    @Volatile private var closed = false

    override fun onBind(intent: Intent?) = null

    @Suppress("DEPRECATION")
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == "stop" || projection != null) {
            stopSelf()
            return START_NOT_STICKY
        }
        try {
            val channel = "lan_screen"
            val builder = if (Build.VERSION.SDK_INT >= 26) {
                requireNotNull(getSystemService(NotificationManager::class.java))
                    .createNotificationChannel(NotificationChannel(channel, "局域网投屏", NotificationManager.IMPORTANCE_LOW))
                Notification.Builder(this, channel)
            } else Notification.Builder(this)
            val stop = PendingIntent.getService(this, 0, Intent(this, ScreenService::class.java).setAction("stop"),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            startForeground(4827, builder.setSmallIcon(android.R.drawable.ic_menu_view)
                .setContentTitle("正在向局域网设备投屏").setOngoing(true)
                .addAction(android.R.drawable.ic_media_pause, "停止投屏", stop).build())
            val permission = requireNotNull(intent?.getParcelableExtra<Intent>("permission"))
            val capture = requireNotNull(requireNotNull(getSystemService(MediaProjectionManager::class.java))
                .getMediaProjection(Activity.RESULT_OK, permission))
            projection = capture
            thread.start()
            val handler = Handler(thread.looper)
            capture.registerCallback(object : MediaProjection.Callback() {
                override fun onStop() { stopSelf() }
            }, Handler(Looper.getMainLooper()))
            val metrics = resources.displayMetrics
            val edge = intent?.getIntExtra("edge", 1440) ?: 1440
            val quality = when (edge) { 960 -> 65; 1920, 2560 -> 90; else -> 80 }
            val scale = minOf(1.0, edge.toDouble() / maxOf(metrics.widthPixels, metrics.heightPixels))
            val width = (metrics.widthPixels * scale).toInt().coerceAtLeast(1)
            val height = (metrics.heightPixels * scale).toInt().coerceAtLeast(1)
            val images = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2)
            reader = images
            val bytes = ByteArrayOutputStream(64 * 1024)
            images.setOnImageAvailableListener({ source ->
                if (closed) return@setOnImageAvailableListener
                try {
                    source.acquireLatestImage()?.use { image ->
                        val now = SystemClock.elapsedRealtime()
                        if (now - last < 64) return@use
                        last = now
                        val plane = image.planes[0]
                        val stride = plane.rowStride / plane.pixelStride
                        val raw = bitmap ?: Bitmap.createBitmap(stride, height, Bitmap.Config.ARGB_8888).also { bitmap = it }
                        raw.copyPixelsFromBuffer(plane.buffer)
                        val crop = if (stride == width) raw else Bitmap.createBitmap(raw, 0, 0, width, height)
                        bytes.reset()
                        crop.compress(Bitmap.CompressFormat.JPEG, quality, bytes)
                        if (bytes.size() > 1_125_000) {
                            bytes.reset()
                            crop.compress(Bitmap.CompressFormat.JPEG, 45, bytes)
                        }
                        if (bytes.size() > 1_125_000) {
                            bytes.reset()
                            crop.compress(Bitmap.CompressFormat.JPEG, 20, bytes)
                        }
                        if (bytes.size() > 1_125_000) {
                            bytes.reset()
                            crop.compress(Bitmap.CompressFormat.JPEG, 9, bytes)
                        }
                        if (crop !== raw) crop.recycle()
                        if (!closed && bytes.size() <= 1_125_000) latest = Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)
                    }
                } catch (_: Exception) { stopSelf() }
            }, handler)
            virtual = requireNotNull(capture.createVirtualDisplay("AutoBackup", width, height, metrics.densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, images.surface, null, handler))
        } catch (_: Exception) { stopSelf() }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        closed = true
        ended = true
        latest = null
        virtual?.release()
        projection?.stop()
        if (thread.isAlive) {
            Handler(thread.looper).post { reader?.close(); bitmap?.recycle() }
            thread.quitSafely()
        }
        super.onDestroy()
    }

    override fun onTaskRemoved(rootIntent: Intent?) { stopSelf() }
}
