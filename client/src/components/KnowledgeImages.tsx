import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import type { KnowledgeQaApi } from '../api/knowledgeQa';

interface KnowledgeImage { kb: string; ref: string }
type Loaded = Record<string, string | null>;

const keyOf = (image: KnowledgeImage) => `${image.kb}|${image.ref}`;

function Lightbox({ urls, index, onIndex, onClose }: { urls: string[]; index: number; onIndex: (index: number) => void; onClose: () => void }) {
    const move = (step: number) => onIndex((index + step + urls.length) % urls.length);
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') onClose();
            else if (event.key === 'ArrowLeft' && urls.length > 1) onIndex((index - 1 + urls.length) % urls.length);
            else if (event.key === 'ArrowRight' && urls.length > 1) onIndex((index + 1) % urls.length);
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [index, urls.length, onIndex, onClose]);
    return createPortal(<div className="kp-lightbox" role="dialog" aria-modal="true" aria-label="查看截图" onClick={onClose}>
        <img src={urls[index]} alt={`相关截图 ${index + 1}`} onClick={event => event.stopPropagation()} />
        <button type="button" className="kp-lightbox-close" aria-label="关闭" title="关闭" onClick={event => { event.stopPropagation(); onClose(); }}><X size={18} /></button>
        {urls.length > 1 && <>
            <button type="button" className="kp-lightbox-nav kp-lightbox-prev" aria-label="上一张" title="上一张" onClick={event => { event.stopPropagation(); move(-1); }}><ChevronLeft size={22} /></button>
            <button type="button" className="kp-lightbox-nav kp-lightbox-next" aria-label="下一张" title="下一张" onClick={event => { event.stopPropagation(); move(1); }}><ChevronRight size={22} /></button>
        </>}
    </div>, document.body);
}

export default function KnowledgeImages({ images, api }: { images: KnowledgeImage[]; api: KnowledgeQaApi }) {
    const [loaded, setLoaded] = useState<Loaded>({});
    const [open, setOpen] = useState<number | null>(null);
    const signature = images.map(keyOf).join(',');

    useEffect(() => {
        const controller = new AbortController();
        const created: string[] = [];
        setLoaded({});
        setOpen(null);
        images.forEach(image => {
            api.fetchImage(image.kb, image.ref, controller.signal).then(blob => {
                if (controller.signal.aborted) return;
                const url = URL.createObjectURL(blob);
                created.push(url);
                setLoaded(current => ({ ...current, [keyOf(image)]: url }));
            }, () => { if (!controller.signal.aborted) setLoaded(current => ({ ...current, [keyOf(image)]: null })); });
        });
        return () => { controller.abort(); created.forEach(url => URL.revokeObjectURL(url)); };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [signature, api]);

    const visible = images.filter(image => loaded[keyOf(image)] !== null);
    if (!visible.length) return null;
    const ready = visible.map(image => loaded[keyOf(image)]).filter((url): url is string => !!url);
    return <div className="kp-images">
        <small>相关截图</small>
        <div className="kp-image-row">
            {visible.map(image => {
                const url = loaded[keyOf(image)];
                return url
                    ? <button key={keyOf(image)} type="button" className="kp-thumb" aria-label="查看截图" onClick={() => setOpen(ready.indexOf(url))}><img src={url} alt="相关截图" /></button>
                    : <span key={keyOf(image)} className="kp-thumb kp-thumb-loading" aria-hidden="true" />;
            })}
        </div>
        {open !== null && ready[open] && <Lightbox urls={ready} index={open} onIndex={setOpen} onClose={() => setOpen(null)} />}
    </div>;
}
