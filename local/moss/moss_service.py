#!/usr/bin/env python
"""Локальный HTTP-сервис MOSS-Audio-4B-Instruct (анализ аудио).

Модель грузится один раз и живёт в памяти. Сервис слушает только 127.0.0.1.

Эндпоинты:
  GET  /health                     -> состояние, устройство, VRAM, квантизация
  POST /analyze  (JSON)            -> {"audio_path"|"audio_base64", "prompt", "max_new_tokens", ...}
  POST /analyze  (audio/* body)    -> сырые байты аудио, имя файла в заголовке X-Filename
  GET  /analyze?path=...&prompt=...-> быстрый вызов
  POST /shutdown                   -> корректное завершение

КВАНТИЗАЦИЯ (--quant). Замер качества разных конфигураций — E-056:
  4bit  — nf4 + double quant, всё в VRAM (базовая конфигурация);
  8bit  — int8, веса ~4 ГБ: помещаются в 8 ГБ VRAM целиком;
  bf16  — без квантизации (~8 ГБ весов): в 8 ГБ VRAM НЕ влезает, поэтому
          часть слоёв уезжает на CPU (offload). Медленнее в разы, но точность
          выше — насколько, показывает замер, а не заявление.

Запуск:
  python moss_service.py [--port 8011] [--host 127.0.0.1] [--quant 4bit|8bit|bf16]

Пути берутся из окружения (по умолчанию — каталог модели владельца):
  MOSS_MODEL_DIR, MOSS_REPO_DIR, MOSS_OFFLOAD_DIR
"""
import argparse
import base64
import importlib.util
import json
import os
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

MODEL_DIR = os.environ.get('MOSS_MODEL_DIR', r'D:\AI-Models\moss-audio-4b\models\moss-audio-4b')
REPO = os.environ.get('MOSS_REPO_DIR', r'D:\AI-Models\moss-audio-4b\MOSS-Audio')
OFFLOAD_DIR = os.environ.get('MOSS_OFFLOAD_DIR', os.path.join(os.environ.get('TEMP', '.'), 'moss-offload'))
sys.path.insert(0, REPO)  # пакет `src` из OpenMOSS/MOSS-Audio

import numpy as np
import soundfile as sf
import torch
from transformers import AutoTokenizer, BitsAndBytesConfig
from src.modeling_moss_audio import MossAudioModel

STATE = {
    'status': 'starting',
    'started_at': time.time(),
    'model_load_s': None,
    'requests': 0,
    'errors': 0,
    'last_error': None,
    # Heartbeat: когда сервис в последний раз реально что-то делал.
    # «Процесс жив» и «процесс отвечает на запросы» — разные вещи, и
    # менеджеру процесса нужно видеть разницу (см. process-manager.mjs).
    'last_request_at': None,
    'last_request_ok': None,
    'pending': 0,
}
MODEL = None
PROCESSOR = None
LOCK = threading.Lock()
QUANT = '4bit'


class AudioFormatError(ValueError):
    """Аудио не читается как звук: код для Node-слоя — moss-audio-format-error.

    ЗАЧЕМ ОТДЕЛЬНЫЙ КЛАСС. Раньше битый файл ронял обработчик с трейсом
    Python («RuntimeError: Format not recognised»), и клиент видел 500 с
    текстом ошибки Python. Теперь это понятный код: файл не звук — так и
    скажи, без стектрейсов.
    """


def load_audio_file(path, sr=16000):
    try:
        data, srate = sf.read(path, dtype='float32', always_2d=True)
    except Exception as e:
        raise AudioFormatError('аудио не читается: %s' % e)
    if data.size == 0:
        raise AudioFormatError('аудио пустое (0 кадров)')
    wav = data.mean(axis=1)
    if srate != sr:
        from math import gcd
        from scipy.signal import resample_poly
        g = gcd(int(srate), int(sr))
        wav = resample_poly(wav, sr // g, srate // g)
    return wav.astype(np.float32)


def load_audio_bytes(blob, sr=16000):
    import io
    try:
        data, srate = sf.read(io.BytesIO(blob), dtype='float32', always_2d=True)
    except Exception as e:
        raise AudioFormatError('аудио не читается: %s' % e)
    if data.size == 0:
        raise AudioFormatError('аудио пустое (0 кадров)')
    wav = data.mean(axis=1)
    if srate != sr:
        from math import gcd
        from scipy.signal import resample_poly
        g = gcd(int(srate), int(sr))
        wav = resample_poly(wav, sr // g, srate // g)
    return wav.astype(np.float32)


def build_processor():
    with open(os.path.join(MODEL_DIR, 'processor_config.json'), encoding='utf-8') as f:
        cfg = json.load(f)
    tok = AutoTokenizer.from_pretrained(MODEL_DIR)
    spec = importlib.util.spec_from_file_location(
        'processing_moss_audio_local', os.path.join(MODEL_DIR, 'processing_moss_audio.py'))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.MossAudioProcessor(
        tokenizer=tok,
        mel_config=cfg.get('mel_config'),
        enable_time_marker=cfg.get('enable_time_marker', True),
        audio_token_id=cfg.get('audio_token_id', 151654),
        audio_start_id=cfg.get('audio_start_id', 151669),
        audio_end_id=cfg.get('audio_end_id', 151670),
    )


def init_model(quant='4bit'):
    """Загрузка модели в выбранной конфигурации.

    ЗАЧЕМ ВАРИАНТЫ. 4-бит — базовая конфигурация: веса ~2.4 ГБ, всё в VRAM.
    8-бит — веса ~4 ГБ, тоже влезают в 8 ГБ. bf16 — веса ~8 ГБ: в VRAM не
    влезают, поэтому часть слоёв уезжает на CPU (device_map='auto' +
    max_memory_config). Точность bf16 выше, скорость ниже — насколько именно,
    показывает замер E-056.
    """
    global MODEL, PROCESSOR
    t0 = time.time()
    kwargs = dict(trust_remote_code=True)
    device_map = {'': 0}

    if quant == '4bit':
        kwargs['quantization_config'] = BitsAndBytesConfig(
            load_in_4bit=True,
            bnb_4bit_quant_type='nf4',
            bnb_4bit_use_double_quant=True,
            bnb_4bit_compute_dtype=torch.bfloat16,
        )
        kwargs['dtype'] = torch.bfloat16
    elif quant == '8bit':
        kwargs['quantization_config'] = BitsAndBytesConfig(load_in_8bit=True)
        kwargs['dtype'] = torch.bfloat16
    elif quant == 'bf16':
        # Без квантизации. Часть весов в VRAM, часть — на CPU: это и есть
        # CPU-offload. Папка offload нужна accelerate для подкачки слоёв.
        # ВНИМАНИЕ: у кастомной модели (trust_remote_code) ключ называется
        # `max_memory`, а не `max_memory_config`: последний уходит в
        # __init__ модели и роняет загрузку с «unexpected keyword argument».
        kwargs['dtype'] = torch.bfloat16
        kwargs['device_map'] = 'auto'
        kwargs['max_memory'] = {0: '6GiB', 'cpu': '32GiB'}
        kwargs['offload_folder'] = OFFLOAD_DIR
        kwargs['offload_state_dict'] = True
        device_map = 'auto'
    else:
        raise ValueError('неизвестная квантизация: %s' % quant)

    MODEL = MossAudioModel.from_pretrained(MODEL_DIR, **kwargs)
    MODEL.eval()
    PROCESSOR = build_processor()
    STATE['model_load_s'] = round(time.time() - t0, 1)
    STATE['status'] = 'ready'
    STATE['device_map'] = str(getattr(MODEL, 'hf_device_map', device_map))
    print('[service] model ready in %.1f s | VRAM %.0f MB | quant %s | device_map %s' % (
        STATE['model_load_s'],
        torch.cuda.memory_allocated() / 1024**2 if torch.cuda.is_available() else 0,
        quant,
        STATE['device_map']), flush=True)


def analyze(audio_path=None, audio_bytes=None, prompt='Describe this audio.',
            max_new_tokens=256, do_sample=False, temperature=1.0, top_p=1.0, top_k=50):
    if audio_path:
        wav = load_audio_file(audio_path, PROCESSOR.config.mel_sr)
    elif audio_bytes is not None:
        wav = load_audio_bytes(audio_bytes, PROCESSOR.config.mel_sr)
    else:
        raise ValueError('нужен audio_path или audio_base64')

    inputs = PROCESSOR(text=prompt, audios=[wav], return_tensors='pt')
    inputs = inputs.to(MODEL.device)
    if inputs.get('audio_data') is not None:
        inputs['audio_data'] = inputs['audio_data'].to(MODEL.dtype)
    inputs['audio_input_mask'] = inputs['input_ids'] == PROCESSOR.audio_token_id

    gen_kwargs = dict(max_new_tokens=int(max_new_tokens), num_beams=1, use_cache=True)
    if do_sample:
        gen_kwargs.update(do_sample=True, temperature=temperature, top_p=top_p, top_k=top_k)
    else:
        gen_kwargs.update(do_sample=False)

    t0 = time.time()
    with torch.no_grad():
        gen = MODEL.generate(**inputs, **gen_kwargs)
    dt = time.time() - t0
    n_new = int(gen.shape[1] - inputs['input_ids'].shape[1])
    text = PROCESSOR.decode(gen[0, inputs['input_ids'].shape[1]:], skip_special_tokens=True)
    return {
        'text': text,
        'audio_seconds': round(len(wav) / PROCESSOR.config.mel_sr, 2),
        'new_tokens': n_new,
        'elapsed_s': round(dt, 2),
        'tokens_per_s': round(n_new / dt, 2) if dt else None,
        'vram_peak_mb': round(torch.cuda.max_memory_allocated() / 1024**2, 1),
    }


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def _send(self, code, payload):
        body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        print('[http] %s - %s' % (self.address_string(), fmt % args), flush=True)

    def do_GET(self):
        url = urlparse(self.path)
        if url.path == '/health':
            free, total = torch.cuda.mem_get_info() if torch.cuda.is_available() else (0, 0)
            self._send(200, {
                'status': STATE['status'],
                'model': 'OpenMOSS-Team/MOSS-Audio-4B-Instruct (local, %s)' % QUANT,
                'quant': QUANT,
                'device_map': STATE.get('device_map'),
                'device': torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'cpu',
                'vram_alloc_mb': round(torch.cuda.memory_allocated() / 1024**2, 1),
                'vram_free_mb': round(free / 1024**2, 1),
                'vram_total_mb': round(total / 1024**2, 1),
                'vram_peak_mb': round(torch.cuda.max_memory_allocated() / 1024**2, 1),
                'model_load_s': STATE['model_load_s'],
                'uptime_s': round(time.time() - STATE['started_at'], 1),
                'requests': STATE['requests'],
                'errors': STATE['errors'],
                'last_error': STATE['last_error'],
                'last_request_at': STATE['last_request_at'],
                'last_request_ok': STATE['last_request_ok'],
                'pending': STATE['pending'],
            })
            return
        if url.path == '/analyze':
            q = parse_qs(url.query)
            path = (q.get('path') or [None])[0]
            if not path:
                self._send(400, {'ok': False, 'error': 'нужен параметр path'})
                return
            self._handle(path=path,
                         prompt=(q.get('prompt') or ['Describe this audio.'])[0],
                         max_new_tokens=int((q.get('max_new_tokens') or ['256'])[0]))
            return
        self._send(404, {'ok': False, 'error': 'not found'})

    def do_POST(self):
        url = urlparse(self.path)
        length = int(self.headers.get('Content-Length') or 0)
        raw = self.rfile.read(length) if length else b''

        if url.path == '/shutdown':
            self._send(200, {'ok': True, 'stopping': True})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return

        if url.path != '/analyze':
            self._send(404, {'ok': False, 'error': 'not found'})
            return

        ctype = (self.headers.get('Content-Type') or '').split(';')[0].strip()
        if ctype.startswith('audio/') or ctype in ('application/octet-stream', 'wav'):
            name = self.headers.get('X-Filename') or 'upload.wav'
            tmp = os.path.join(os.environ.get('TEMP', '.'), '_moss_%d_%s' % (int(time.time()), os.path.basename(name)))
            with open(tmp, 'wb') as f:
                f.write(raw)
            try:
                self._handle(path=tmp, prompt=self.headers.get('X-Prompt') or 'Describe this audio.',
                             max_new_tokens=int(self.headers.get('X-Max-New-Tokens') or 256))
            finally:
                try:
                    os.remove(tmp)
                except OSError:
                    pass
            return

        try:
            payload = json.loads(raw.decode('utf-8') or '{}')
        except Exception as e:
            self._send(400, {'ok': False, 'error': 'плохой JSON: %s' % e})
            return

        path = payload.get('audio_path')
        b64 = payload.get('audio_base64')
        audio_bytes = None
        if not path and b64:
            audio_bytes = base64.b64decode(b64)
        self._handle(
            path=path,
            audio_bytes=audio_bytes,
            prompt=payload.get('prompt') or 'Describe this audio.',
            max_new_tokens=int(payload.get('max_new_tokens') or 256),
            do_sample=bool(payload.get('do_sample', False)),
            temperature=float(payload.get('temperature', 1.0)),
            top_p=float(payload.get('top_p', 1.0)),
            top_k=int(payload.get('top_k', 50)),
        )

    def _handle(self, path=None, audio_bytes=None, prompt='Describe this audio.',
                max_new_tokens=256, do_sample=False, temperature=1.0, top_p=1.0, top_k=50):
        if STATE['status'] != 'ready':
            self._send(503, {'ok': False, 'error': 'model not ready'})
            return
        STATE['pending'] += 1
        STATE['last_request_at'] = time.time()
        try:
            with LOCK:
                result = analyze(audio_path=path, audio_bytes=audio_bytes, prompt=prompt,
                                 max_new_tokens=max_new_tokens, do_sample=do_sample,
                                 temperature=temperature, top_p=top_p, top_k=top_k)
            STATE['requests'] += 1
            STATE['last_request_ok'] = True
            self._send(200, {'ok': True, **result})
        except AudioFormatError as e:
            # Файл не звук — это не авария сервиса, а понятный отказ по
            # входным данным. Отдельный код: Node-слой превращает его в
            # 400 с кодом moss-audio-format-error, а не в 500.
            STATE['errors'] += 1
            STATE['last_request_ok'] = False
            STATE['last_error'] = 'AudioFormatError: %s' % str(e)[:400]
            self._send(400, {'ok': False, 'error': str(e)[:400],
                             'code': 'moss-audio-format-error'})
        except Exception as e:
            STATE['errors'] += 1
            STATE['last_request_ok'] = False
            STATE['last_error'] = '%s: %s' % (type(e).__name__, str(e)[:400])
            traceback.print_exc()
            self._send(500, {'ok': False, 'error': STATE['last_error']})
        finally:
            STATE['pending'] = max(0, STATE['pending'] - 1)


def main():
    global QUANT
    ap = argparse.ArgumentParser()
    ap.add_argument('--host', default='127.0.0.1')
    ap.add_argument('--port', type=int, default=8011)
    ap.add_argument('--quant', choices=['4bit', '8bit', 'bf16'], default='4bit')
    args = ap.parse_args()
    QUANT = args.quant

    print('[service] loading model (%s)...' % QUANT, flush=True)
    init_model(args.quant)
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print('[service] listening on http://%s:%d  (POST /analyze, GET /health)' % (args.host, args.port), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        print('[service] stopped', flush=True)


if __name__ == '__main__':
    main()
