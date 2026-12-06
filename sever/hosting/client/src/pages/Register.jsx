import { useState } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import axios from 'axios'
import { UserPlus, User, Mail, LockKeyhole, Eye, EyeOff } from 'lucide-react'
import { useTranslation } from '../i18n/LanguageContext'
import './Auth.css'

function Register({ onLogin }) {
  const navigate = useNavigate()
  const { t } = useTranslation()
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [pendingVerification, setPendingVerification] = useState(false)

  const handleSubmit = async (e) => {
    e.preventDefault()
    setError('')

    if (password !== confirmPassword) {
      setError(t('auth.register.passwordMismatch'))
      return
    }

    if (password.length < 6) {
      setError(t('auth.register.passwordTooShort'))
      return
    }

    setLoading(true)

    try {
      const response = await axios.post('/api/auth/register', {
        name,
        email,
        password
      })

      if (response.data.requiresEmailVerification) {
        setPendingVerification(true)
        return
      }

      onLogin(response.data.token)
      navigate('/dashboard')
    } catch (err) {
      setError(err.response?.data?.error || t('auth.register.error'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="auth-container">
      <div className="auth-card">

        <div className="auth-header">
          <Link to="/" className="auth-logo">
            <img src={`${import.meta.env.BASE_URL}logo.png`} alt="Vagalun" />
          </Link>
          <h1>{t('auth.register.title')}</h1>
          <p>{t('auth.register.subtitle')}</p>
        </div>

        {error && <div className="alert alert-error">{error}</div>}

        {pendingVerification ? (
          <div className="alert alert-success">
            {t('auth.register.pendingVerification')} <strong>{email}</strong>.
            {' '}{t('auth.register.pendingVerificationTail')}
          </div>
        ) : (
          <form onSubmit={handleSubmit}>
            <div className="form-group">
              <label>{t('auth.register.name')}</label>
              <div className="input-wrapper">
                <User className="input-icon" size={19} strokeWidth={1.8} />
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t('auth.register.namePlaceholder')}
                  required
                />
              </div>
            </div>

            <div className="form-group">
              <label>{t('auth.register.email')}</label>
              <div className="input-wrapper">
                <Mail className="input-icon" size={19} strokeWidth={1.8} />
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder={t('auth.login.emailPlaceholder')}
                  required
                />
              </div>
            </div>

            <div className="form-group">
              <label>{t('auth.register.password')}</label>
              <div className="input-wrapper">
                <LockKeyhole className="input-icon" size={19} strokeWidth={1.8} />
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  required
                />
                <button
                  type="button"
                  className="password-toggle"
                  onClick={() => setShowPassword(!showPassword)}
                  aria-label={showPassword ? t('auth.login.hidePassword') : t('auth.login.showPassword')}
                >
                  {showPassword ? <EyeOff size={19} /> : <Eye size={19} />}
                </button>
              </div>
            </div>

            <div className="form-group">
              <label>{t('auth.register.confirmPassword')}</label>
              <div className="input-wrapper">
                <LockKeyhole className="input-icon" size={19} strokeWidth={1.8} />
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="••••••••"
                  required
                />
              </div>
            </div>

            <button
              type="submit"
              className="btn-primary"
              disabled={loading}
            >
              {loading ? (
                t('auth.register.submitting')
              ) : (
                <>
                  <UserPlus size={18} />
                  {t('auth.register.submit')}
                </>
              )}
            </button>
          </form>
        )}

        <p className="auth-footer">
          {t('auth.register.haveAccount')} <Link to="/login">{t('auth.register.doLogin')}</Link>
        </p>

      </div>
    </div>
  )
}

export default Register
