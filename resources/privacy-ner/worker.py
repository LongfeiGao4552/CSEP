"""Offline AstrLink Guard adapter. JSON-lines transport returns only UTF-16 offsets.
No classifier, application imports, network access or persistent request data.
"""
import argparse
import ipaddress
import json
import os
from pathlib import Path
import re
import sys
import time
import unicodedata

for name in ('OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'NUMEXPR_NUM_THREADS'):
    os.environ[name] = '1'
os.environ['TOKENIZERS_PARALLELISM'] = 'false'

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

LABELS = dict(private_address='address', payment_card='bank', phone='phone', private_person='person',
              email='email', private_date='private_date', account='account', ip_address='ip_address',
              url='url', common_secret='credential')
ALIASES = re.compile(r'\[\[SEP_(?:ADDRESS|BANK|PHONE|PERSON|EMAIL|PRIVATE_DATE|ACCOUNT|IP_ADDRESS|URL|CREDENTIAL|IDENTITY)_[a-f0-9]{16}_[a-f0-9]{12}\]\]')
FOLD = str.maketrans({c: unicodedata.normalize('NFKC', c) for c in '０１２３４５６７８９＋－．Ｘｘ　\u00a0'})
PLACEHOLDER = re.compile(r'(?:redacted|masked|placeholder|changeme|undefined|null|none|xxx+|your[-_]\S+|\$\{.*\}|\{\{.*\}\})$', re.I)


class Engine:
    def __init__(self, root):
        self.tokenizer = Tokenizer.from_file(str(root / 'tokenizer.json'))
        # The tokenizer includes model special tokens in the 512-token limit;
        # overflow windows use a 128-content-token stride overlap and source offsets.
        self.tokenizer.enable_truncation(max_length=512, stride=128)
        label_map = json.loads((root / 'config.json').read_text(encoding='utf8'))['id2label']
        self.labels = [label_map[str(i)] for i in range(21)]
        if set(self.labels) != {'O', *(f'{tag}-{kind}' for kind in LABELS for tag in ('B', 'I'))}:
            raise ValueError('model taxonomy')
        options = ort.SessionOptions()
        options.intra_op_num_threads = options.inter_op_num_threads = 1
        self.session = ort.InferenceSession(str(root / 'model_int8.onnx'), options, providers=['CPUExecutionProvider'])

    def window(self, tok):
        if len(tok.ids) > 512:
            raise ValueError('token limit')
        ids = np.asarray([tok.ids], dtype=np.int64)
        logits, = self.session.run(['logits'], {'input_ids': ids, 'attention_mask': np.ones_like(ids),
                                                  'token_type_ids': np.zeros_like(ids)})
        p = np.exp(logits[0] - logits[0].max(axis=1, keepdims=True))
        p /= p.sum(axis=1, keepdims=True)
        spans, current = [], None
        for lid, score, (start, end) in zip(p.argmax(1), p.max(1), tok.offsets):
            if start == end:
                continue
            tag, _, label = self.labels[lid].partition('-')
            if tag == 'O':
                current = None
            elif tag == 'B' or current is None or current[2] != label:
                current = [start, end, label, float(score)]
                spans.append(current)
            else:
                current[1] = end
                current[3] = min(current[3], float(score))
        return spans

    def inspect(self, text, budget, deadline):
        visible = ALIASES.sub(lambda m: ' ' * len(m[0]), text)
        encoded = self.tokenizer.encode(visible)
        found = {}
        for window in (encoded, *encoded.overflowing):
            if not any(end > start for start, end in window.offsets):
                continue
            if budget[0] <= 0 or time.time_ns() // 1_000_000 >= deadline:
                return None
            budget[0] -= 1
            for left, right, label, score in self.window(window):
                if score < 0.8 or not 0 <= left < right <= len(visible):
                    continue
                kind, value = LABELS[label], visible[left:right]
                compact = re.sub(r'[ \t.\-]', '', value.translate(FOLD))
                phone = re.fullmatch(r'(?:(?:\+?86|0086))?1[3-9]\d{9}', compact)
                if kind == 'phone' and not phone or kind == 'bank' and (phone or not re.fullmatch(r'\d{8,34}', compact)):
                    continue
                if kind not in ('phone', 'bank', 'address') and (PLACEHOLDER.fullmatch(value) or re.search(r'\*{2,}|[•●]{2,}', value)):
                    continue
                if kind == 'ip_address':
                    try:
                        ipaddress.ip_address(value)
                    except ValueError:
                        continue
                found[(left, right, kind)] = None
                if len(found) > 2048:
                    return None
        utf16 = [0]
        for char in text:
            utf16.append(utf16[-1] + (2 if ord(char) > 0xffff else 1))
        return [[utf16[start], utf16[end], kind] for start, end, kind in found]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--model', type=Path, required=True)
    engine = Engine(parser.parse_args().model)
    print('{"ready":1}', flush=True)
    while line := sys.stdin.buffer.readline(524289):
        if len(line) > 524288 or not line.endswith(b'\n'):
            return
        job = json.loads(line)
        ident, texts, deadline = job['id'], job['texts'], job['until']
        if (type(ident) is not int or not 0 < ident <= 2**53 - 1 or type(deadline) is not int
                or not isinstance(texts, list) or not 0 < len(texts) <= 32
                or any(not isinstance(t, str) or len(t.encode('utf-16-le', errors='surrogatepass')) > 20_000 for t in texts)):
            return
        budget, spans = [64], []
        for text in texts:
            try:
                spans.append(engine.inspect(text, budget, deadline))
            except Exception:
                spans.append(None)
        print(json.dumps(dict(id=ident, status='ok', spans=spans), separators=(',', ':')), flush=True)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.exit(1)
