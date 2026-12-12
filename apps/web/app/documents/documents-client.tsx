'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  Check,
  FileText,
  LoaderCircle,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-react';

import { apiFetch, isUnauthorized } from '../../lib/api';

type DocumentRecord = {
  id: string;
  name: string;
  status: 'queued' | 'processing' | 'ready' | 'failed' | null;
  error_code: string | null;
  error_message: string | null;
  page_count: number | null;
  version_number: number | null;
  uploaded_at: string | null;
  current_version_number: number | null;
  current_uploaded_at: string | null;
};

function formatDate(value: string | null): string {
  if (!value) return '—';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(value));
}

function Status({ document }: { document: DocumentRecord }) {
  if (document.status === 'ready') {
    return (
      <span className="status status-ready">
        <Check size={14} /> Ready
      </span>
    );
  }
  if (document.status === 'failed') {
    return (
      <span className="status status-failed">
        <AlertCircle size={14} /> Failed
      </span>
    );
  }
  return (
    <span className="status status-pending">
      <LoaderCircle size={14} className="spin" /> {document.status ?? 'Queued'}
    </span>
  );
}

export default function DocumentsClient() {
  const router = useRouter();
  const [documents, setDocuments] = useState<DocumentRecord[]>([]);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [deletingId, setDeletingId] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      try {
        const result = await apiFetch<{ documents: DocumentRecord[] }>('/documents');
        if (!active) return;
        setDocuments(result.documents);
        setLoading(false);
        if (
          result.documents.some((item) => item.status === 'queued' || item.status === 'processing')
        ) {
          timer = setTimeout(() => void refresh(), 1200);
        }
      } catch (reason) {
        if (!active) return;
        if (isUnauthorized(reason)) {
          router.replace('/login');
          return;
        }
        setLoading(false);
        setError(reason instanceof Error ? reason.message : 'Unable to load documents.');
      }
    };
    void refresh();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [refreshKey, router]);

  async function deleteDocument(item: DocumentRecord) {
    if (!window.confirm(`Delete ${item.name} and all of its versions?`)) return;
    setDeletingId(item.id);
    setError('');
    try {
      await apiFetch(`/documents/${item.id}`, { method: 'DELETE' });
      setRefreshKey((key) => key + 1);
    } catch (reason) {
      if (isUnauthorized(reason)) {
        router.replace('/login');
        return;
      }
      setError(reason instanceof Error ? reason.message : 'Delete failed.');
    } finally {
      setDeletingId('');
    }
  }

  async function submitUpload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedFile) return;
    setUploading(true);
    setError('');
    const form = new FormData();
    form.append('file', selectedFile);
    try {
      await apiFetch('/documents', { method: 'POST', body: form });
      setSelectedFile(null);
      const input = document.getElementById('document-file') as HTMLInputElement | null;
      if (input) input.value = '';
      setRefreshKey((key) => key + 1);
    } catch (reason) {
      if (isUnauthorized(reason)) {
        router.replace('/login');
        return;
      }
      setError(reason instanceof Error ? reason.message : 'Upload failed.');
    } finally {
      setUploading(false);
    }
  }

  return (
    <main className="page-stack">
      <section className="page-heading">
        <div>
          <div className="eyebrow">LIBRARY / FILES</div>
          <h1>Documents</h1>
        </div>
        <button
          className="icon-button"
          type="button"
          title="Refresh documents"
          onClick={() => setRefreshKey((key) => key + 1)}
        >
          <RefreshCw size={17} aria-hidden="true" />
          <span className="sr-only">Refresh documents</span>
        </button>
      </section>

      <section className="upload-section" aria-label="Upload document">
        <form className="upload-form" onSubmit={submitUpload}>
          <div className="upload-intro">
            <span className="upload-icon">
              <Upload size={19} aria-hidden="true" />
            </span>
            <div>
              <h2>Add to your library</h2>
              <p>
                PDF <span>·</span> DOCX <span>·</span> TXT
              </p>
            </div>
          </div>
          <label
            className={`file-picker ${selectedFile ? 'has-file' : ''}`}
            htmlFor="document-file"
          >
            <FileText size={17} aria-hidden="true" />
            <span>{selectedFile?.name ?? 'Choose document'}</span>
            <input
              id="document-file"
              type="file"
              accept=".pdf,.docx,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain"
              onChange={(event) => setSelectedFile(event.currentTarget.files?.[0] ?? null)}
            />
          </label>
          <button
            className="button button-primary"
            type="submit"
            disabled={!selectedFile || uploading}
          >
            {uploading ? <LoaderCircle size={16} className="spin" /> : <Upload size={16} />}
            {uploading ? 'Uploading' : 'Upload'}
          </button>
        </form>
        {error && (
          <div className="inline-error" role="alert">
            <AlertCircle size={16} />
            {error}
          </div>
        )}
      </section>

      <section className="document-section">
        <div className="section-heading">
          <h2>Your library</h2>
          <span className="count-label">
            {documents.length} {documents.length === 1 ? 'document' : 'documents'}
          </span>
        </div>
        <div className="document-table-wrap">
          <table className="document-table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Latest version</th>
                <th scope="col">Pages</th>
                <th scope="col">Status</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {documents.map((item) => (
                <tr key={item.id}>
                  <td>
                    <div className="document-name">
                      <span className="file-type-icon">
                        <FileText size={17} />
                      </span>
                      <span>{item.name}</span>
                    </div>
                    {item.status === 'failed' && item.error_message && (
                      <div className="document-error" role="status">
                        {item.error_message} <span>({item.error_code})</span>
                      </div>
                    )}
                    {item.status === 'ready' && item.current_version_number && (
                      <div className="document-subline">
                        Current: v{item.current_version_number} · uploaded{' '}
                        {formatDate(item.current_uploaded_at)}
                      </div>
                    )}
                  </td>
                  <td>
                    {item.version_number ? `v${item.version_number}` : '—'}
                    <span className="table-subline">{formatDate(item.uploaded_at)}</span>
                  </td>
                  <td>{item.page_count ?? '—'}</td>
                  <td>
                    <Status document={item} />
                  </td>
                  <td>
                    <button
                      className="icon-button icon-button-small"
                      type="button"
                      title={`Delete ${item.name}`}
                      disabled={deletingId === item.id}
                      onClick={() => void deleteDocument(item)}
                    >
                      {deletingId === item.id ? (
                        <LoaderCircle size={16} className="spin" />
                      ) : (
                        <Trash2 size={16} />
                      )}
                      <span className="sr-only">Delete {item.name}</span>
                    </button>
                  </td>
                </tr>
              ))}
              {!loading && documents.length === 0 && (
                <tr>
                  <td colSpan={5} className="empty-row">
                    <FileText size={20} />
                    <span>No documents yet</span>
                  </td>
                </tr>
              )}
              {loading && documents.length === 0 && (
                <tr>
                  <td colSpan={5} className="empty-row">
                    <LoaderCircle size={18} className="spin" />
                    <span>Loading library</span>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}
